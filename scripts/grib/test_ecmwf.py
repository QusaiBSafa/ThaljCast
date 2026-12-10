"""ECMWF path on SYNTHETIC files served from memory (synthetic.py)."""

from datetime import datetime, timezone

import numpy as np
import pytest

pytest.importorskip("eccodes")

import ecmwf_open  # noqa: E402
from crop import NX, NY  # noqa: E402
from engine import DataError  # noqa: E402
from idx import SelectionError  # noqa: E402
from synthetic import ecmwf_precip_m, serve_ecmwf  # noqa: E402

RUN = datetime(2026, 12, 8, 0, tzinfo=timezone.utc)
AVAIL = datetime(2026, 12, 8, 7, 50, tzinfo=timezone.utc)
ROOT = "https://example.invalid/ecmwf"


def test_step_table_matches_the_plan():
    assert len(ecmwf_open.STEPS) == 84 and ecmwf_open.STEPS[47] == 144 and ecmwf_open.STEPS[48] == 150 and ecmwf_open.STEPS[-1] == 360


def test_urls_follow_the_documented_pattern():
    assert ecmwf_open.index_url("https://data.ecmwf.int/forecasts", RUN, 6) == "https://data.ecmwf.int/forecasts/20261208/00z/ifs/0p25/oper/20261208000000-6h-oper-fc.index"
    assert ecmwf_open.data_url("R", RUN, 360).endswith("/20261208000000-360h-oper-fc.grib2")


def test_default_roots_come_from_the_installed_client():
    pytest.importorskip("ecmwf.opendata")
    roots = dict(ecmwf_open.default_roots())
    assert roots["aws"].startswith("https://") and roots["ecmwf"].startswith("https://")


def test_find_complete_run_falls_back_to_the_second_root():
    http = serve_ecmwf(RUN, 12, root=ROOT + "-b", avail=AVAIL)
    roots = [("a", ROOT + "-a"), ("b", ROOT + "-b")]
    now = datetime(2026, 12, 8, 9, 0, tzinfo=timezone.utc)
    run, name, root, avail = ecmwf_open.find_complete_run(http, roots, now, max_step=12)
    assert (run, name, root, avail) == (RUN, "b", ROOT + "-b", AVAIL)
    assert ecmwf_open.find_complete_run(http, [("a", ROOT + "-a")], now, max_step=12) is None


def test_fetch_run_values_and_units():
    http = serve_ecmwf(RUN, 12, root=ROOT)
    data = ecmwf_open.fetch_run(http, "test", ROOT, RUN, AVAIL, workers=3, max_step=12)
    assert data.vars["precip_acc"].hours == [3, 6, 9, 12]
    la = np.array(37.0)
    # tp is metres in the file, mm in the output
    assert data.vars["precip_acc"].data[3, 0, 0] == pytest.approx(float(ecmwf_precip_m(12)(la, np.array(32.5))) * 1000, rel=1e-4)
    assert data.vars["snow_acc"].data[3, 0, 0] == pytest.approx(0.4 * data.vars["precip_acc"].data[3, 0, 0], rel=1e-3)
    assert data.vars["t1000"].unit == "C" and data.vars["t1000"].data[0, 0, 0] == pytest.approx(281.0 - 273.15, abs=1e-3)
    assert data.vars["gh700"].data[0, 5, 5] == pytest.approx(3010.0, rel=1e-5)
    assert data.vars["precip_acc"].data.shape == (4, NY, NX)


def test_six_hourly_steps_are_read_past_144():
    http = serve_ecmwf(RUN, 156, root=ROOT)
    data = ecmwf_open.fetch_run(http, "test", ROOT, RUN, AVAIL, workers=4, max_step=156)
    assert data.vars["precip_acc"].hours[-3:] == [144, 150, 156]
    assert len(data.vars["precip_acc"].hours) == 50


def test_missing_param_fails_closed():
    http = serve_ecmwf(RUN, 12, root=ROOT, drop={"tp"})
    with pytest.raises(SelectionError, match="param=tp"):
        ecmwf_open.fetch_run(http, "test", ROOT, RUN, AVAIL, workers=2, max_step=12)


def test_wrong_units_fail_closed():
    http = serve_ecmwf(RUN, 12, root=ROOT, tp_units_bad=True)  # tp in kg m**-2 instead of m
    with pytest.raises(DataError, match="units"):
        ecmwf_open.fetch_run(http, "test", ROOT, RUN, AVAIL, workers=2, max_step=12)


def test_non_monotonic_accumulation_fails_closed():
    http = serve_ecmwf(RUN, 12, root=ROOT)
    import json

    from synthetic import build_ecmwf_file

    # step 12 carries a negative accumulation, i.e. a decrease from step 9; the message still says endStep 12,
    # so only the monotonic check can catch it
    body, idx = build_ecmwf_file(12, tp_scale=-1.0)
    http.files[ecmwf_open.data_url(ROOT, RUN, 12)] = body
    http.files[ecmwf_open.index_url(ROOT, RUN, 12)] = idx.encode()
    assert json.loads(idx.splitlines()[0])["param"] == "tp"
    with pytest.raises(DataError, match="not monotonic"):
        ecmwf_open.fetch_run(http, "test", ROOT, RUN, AVAIL, workers=2, max_step=12)


class _FailingRoot:
    """Wraps a FakeHttp; every GET under `bad_prefix` fails like a server that keeps answering HTTP 503."""

    def __init__(self, inner, bad_prefix):
        self.inner, self.bad_prefix = inner, bad_prefix
        self.stats = None

    def head(self, url):
        return self.inner.head(url)

    def get_text(self, url):
        if url.startswith(self.bad_prefix):
            from net import FetchError

            raise FetchError(f"GET {url} failed after 6 attempts (HTTP 503)")
        return self.inner.get_text(url)

    def get_range(self, url, offset, length):
        return self.inner.get_range(url, offset, length)


def test_roots_with_run_lists_every_root_that_has_the_run():
    a = serve_ecmwf(RUN, 12, root=ROOT + "-a", avail=AVAIL)
    b = serve_ecmwf(RUN, 12, root=ROOT + "-b", avail=AVAIL)
    a.files.update(b.files)
    a.last_modified.update(b.last_modified)
    now = datetime(2026, 12, 8, 9, 0, tzinfo=timezone.utc)
    got = ecmwf_open.roots_with_run(a, [("a", ROOT + "-a"), ("b", ROOT + "-b"), ("c", ROOT + "-c")], RUN, now, max_step=12)
    assert [n for n, _, _ in got] == ["a", "b"]


def test_a_failing_server_is_a_fetch_failure_but_bad_data_is_not():
    http = _FailingRoot(serve_ecmwf(RUN, 12, root=ROOT), ROOT)
    with pytest.raises(DataError) as exc:
        ecmwf_open.fetch_run(http, "a", ROOT, RUN, AVAIL, workers=2, max_step=12)
    assert ecmwf_open.is_fetch_failure(exc.value)
    bad = serve_ecmwf(RUN, 12, root=ROOT, tp_units_bad=True)
    with pytest.raises(DataError) as exc2:
        ecmwf_open.fetch_run(bad, "a", ROOT, RUN, AVAIL, workers=2, max_step=12)
    assert not ecmwf_open.is_fetch_failure(exc2.value)


def test_accumulation_noise_is_clamped_up_to_the_ecmwf_tolerance_and_larger_drops_fail():
    from engine import check_accumulation

    base = np.zeros((3, NY, NX))
    base[0] = 1.0
    base[1] = 1.0 - 0.061  # the decrease seen in the first real run (packing noise)
    base[2] = 1.5
    out = check_accumulation("precip_acc", [3, 6, 9], base, ecmwf_open.ACC_TOLERANCE_MM)
    assert out[1].min() == pytest.approx(1.0) and out[2].min() == pytest.approx(1.5)
    base[1] = 1.0 - 0.4  # a real drop is not noise
    with pytest.raises(DataError, match="decreases"):
        check_accumulation("precip_acc", [3, 6, 9], base, ecmwf_open.ACC_TOLERANCE_MM)
    base[1] = 1.0 - 0.061
    with pytest.raises(DataError, match="decreases"):
        check_accumulation("precip_acc", [3, 6, 9], base)  # the strict default (GFS) still rejects it
