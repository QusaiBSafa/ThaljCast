"""The command line: run selection, skipping, failures, probe and the files written. SYNTHETIC data."""

import json
import os
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pytest

pytest.importorskip("eccodes")

import ecmwf_open  # noqa: E402
import fetch  # noqa: E402
import gfs  # noqa: E402
from crop import GRID_META, NX, NY  # noqa: E402
from synthetic import FakeHttp, serve_ecmwf, serve_gfs  # noqa: E402

RUN = datetime(2026, 12, 8, 0, tzinfo=timezone.utc)
NOW = datetime(2026, 12, 8, 9, 0, tzinfo=timezone.utc)
AVAIL = datetime(2026, 12, 8, 5, 30, tzinfo=timezone.utc)
ROOT = "https://example.invalid/ecmwf"
ROOTS = [("test", ROOT)]


@pytest.fixture
def small(monkeypatch):
    """Shrink the hour tables so a run has a handful of files; the full tables are used in test_full_runs."""
    monkeypatch.setattr(gfs, "PRECIP_HOURS", [1, 2, 3, 4, 5, 6])
    monkeypatch.setattr(gfs, "PL_HOURS", [3, 6])
    monkeypatch.setattr(ecmwf_open, "STEPS", [3, 6])


def both() -> FakeHttp:
    h = serve_gfs(RUN, 6, avail=AVAIL)
    h.files.update(serve_ecmwf(RUN, 6, root=ROOT, avail=AVAIL).files)
    h.last_modified.update(serve_ecmwf(RUN, 6, root=ROOT, avail=AVAIL).last_modified)
    return h


def run_main(tmp_path: Path, *argv: str, http=None) -> int:
    return fetch.main(["--out", str(tmp_path), "--workers", "3", *argv], http=http or both(), now=NOW, roots=ROOTS)


def test_writes_meta_and_fields_for_both_models(small, tmp_path, capsys):
    assert run_main(tmp_path) == 0
    for model in ("gfs", "ecmwf"):
        d = tmp_path / model / "2026120800"
        meta = json.loads((d / "meta.json").read_text())
        assert meta["format"] == 1 and meta["model"] == model and meta["run"] == "2026-12-08T00:00Z"
        assert meta["availableAt"] == "2026-12-08T05:30Z"
        assert meta["grid"] == GRID_META and (meta["grid"]["ny"], meta["grid"]["nx"]) == (39, 31)
        n = sum(len(v["hours"]) for v in meta["vars"].values())
        assert len(meta["offsets"]) == n
        raw = np.fromfile(d / "fields.f32", dtype="<f4")
        assert raw.size == n * NY * NX
        off = meta["offsets"]["precip_acc/6"]
        assert off % 4 == 0 and np.isfinite(raw[off // 4 : off // 4 + NY * NX]).all()
        assert meta["vars"]["precip_acc"]["unit"] == "mm" and meta["vars"]["t850"]["unit"] == "C"
        assert meta["log"] and meta["stats"]["seconds"] >= 0
    assert not list((tmp_path / "gfs").glob(".*partial"))


def test_skip_if_not_newer_downloads_nothing(small, tmp_path, capsys):
    http = both()
    assert run_main(tmp_path, "--skip-if-not-newer", "2026-12-08T00:00Z", http=http) == 0
    out = capsys.readouterr().out
    assert "gfs: nothing to do, run 2026-12-08T00:00Z is not newer than 2026-12-08T00:00Z" in out
    assert "ecmwf: nothing to do" in out
    assert http.range_requests == [] and not (tmp_path / "gfs").exists()


def test_skip_applies_per_model_and_an_older_value_does_not_skip(small, tmp_path):
    assert run_main(tmp_path, "--skip-if-not-newer", "gfs=2026-12-08T00:00Z") == 0
    assert not (tmp_path / "gfs").exists() and (tmp_path / "ecmwf" / "2026120800" / "meta.json").exists()
    assert run_main(tmp_path, "--model", "gfs", "--skip-if-not-newer", "2026-12-07T12:00Z") == 0
    assert (tmp_path / "gfs" / "2026120800" / "meta.json").exists()


def test_one_model_failing_does_not_stop_the_other_and_writes_nothing_for_it(small, tmp_path, capsys):
    http = serve_gfs(RUN, 6, avail=AVAIL, drop={"CPOFP"})
    http.files.update(serve_ecmwf(RUN, 6, root=ROOT, avail=AVAIL).files)
    http.last_modified.update(serve_ecmwf(RUN, 6, root=ROOT, avail=AVAIL).last_modified)
    assert run_main(tmp_path, http=http) == 1
    assert not (tmp_path / "gfs").exists()
    assert (tmp_path / "ecmwf" / "2026120800" / "meta.json").exists()
    assert "gfs: failed, nothing written" in capsys.readouterr().err


def test_no_complete_run_is_an_error(small, tmp_path, capsys):
    assert run_main(tmp_path, "--model", "gfs", http=FakeHttp()) == 1
    assert "no complete GFS run" in capsys.readouterr().err


def test_explicit_run_must_exist(small, tmp_path):
    assert run_main(tmp_path, "--model", "gfs", "--run", "2026120712") == 1  # not served


def test_bad_arguments_exit_2(small, tmp_path):
    assert run_main(tmp_path, "--run", "2026120806") == 2
    assert run_main(tmp_path, "--run", "yesterday") == 2
    assert run_main(tmp_path, "--skip-if-not-newer", "soon") == 2
    assert run_main(tmp_path, "--skip-if-not-newer", "icon=2026-12-08T00:00Z") == 2


def test_probe_reports_and_writes_no_run_files(small, tmp_path, capsys):
    assert run_main(tmp_path, "--probe") == 0
    out = capsys.readouterr().out
    assert "APCP total" in out and "CPOFP" in out and "decoded APCP total" in out
    assert "keys on the first index line" in out and "decoded tp" in out
    assert (tmp_path / "probe" / "report.txt").exists()
    assert (tmp_path / "probe" / "samples" / "gfs-f006.idx").exists() or (tmp_path / "probe" / "samples").exists()
    assert not (tmp_path / "gfs" / "2026120800").exists() and not (tmp_path / "ecmwf" / "2026120800").exists()
    assert json.loads((tmp_path / "probe" / "result.json").read_text()) == {"gfs": True, "ecmwf": True}


def test_probe_goes_red_and_says_why_when_a_field_is_missing(small, tmp_path, capsys):
    http = serve_gfs(RUN, 6, avail=AVAIL, drop={"CPOFP"})
    http.files.update(serve_ecmwf(RUN, 6, root=ROOT, avail=AVAIL).files)
    http.last_modified.update(serve_ecmwf(RUN, 6, root=ROOT, avail=AVAIL).last_modified)
    assert run_main(tmp_path, "--probe", http=http) == 1
    assert "PROBLEM: CPOFP: missing at" in capsys.readouterr().out


def test_full_runs_with_the_real_hour_tables(tmp_path):
    """Every chunk end hour is present for both models: this is what the TS reader requires."""
    http = serve_gfs(RUN, 360, avail=AVAIL)
    e = serve_ecmwf(RUN, 360, root=ROOT, avail=AVAIL)
    http.files.update(e.files)
    http.last_modified.update(e.last_modified)
    out = Path(os.environ.get("GRIB_TEST_KEEP_OUT") or tmp_path)
    assert run_main(out, http=http) == 0
    for model in ("gfs", "ecmwf"):
        meta = json.loads((out / model / "2026120800" / "meta.json").read_text())
        chunk_ends = list(range(3, 169, 3)) + list(range(174, 361, 6))
        # ECMWF has no native data at 147/153/159/165 h (6-hourly there); the TS reader interpolates those
        required = [h for h in chunk_ends if model == "gfs" or h not in (147, 153, 159, 165)]
        for var in ("precip_acc", "snow_acc", "t1000", "t925", "t850", "t700", "gh1000", "gh925", "gh850", "gh700"):
            assert set(required) <= set(meta["vars"][var]["hours"]), (model, var)
        assert len(meta["vars"]["precip_acc"]["hours"]) == (200 if model == "gfs" else 84)


class FailingText:
    """Wraps a FakeHttp; GETs of text files under `bad` fail like a server that keeps answering HTTP 503."""

    def __init__(self, inner, bad):
        self.inner, self.bad, self.stats = inner, bad, None

    def head(self, url):
        return self.inner.head(url)

    def get_range(self, url, offset, length):
        return self.inner.get_range(url, offset, length)

    def get_text(self, url):
        if url.startswith(self.bad):
            from net import FetchError

            raise FetchError(f"GET {url} failed after 6 attempts (HTTP 503)")
        return self.inner.get_text(url)


def two_servers() -> FakeHttp:
    h = both()
    b = serve_ecmwf(RUN, 6, root=ROOT + "-b", avail=AVAIL)
    h.files.update(b.files)
    h.last_modified.update(b.last_modified)
    return h


def test_ecmwf_falls_back_to_the_second_server_when_the_first_keeps_failing(small, tmp_path, capsys):
    http = FailingText(two_servers(), ROOT + "/")
    roots = [("aws", ROOT), ("origin", ROOT + "-b")]
    assert fetch.main(["--out", str(tmp_path), "--workers", "3", "--model", "ecmwf"], http=http, now=NOW, roots=roots) == 0
    out = capsys.readouterr().out
    assert "reading aws failed" in out and "trying origin" in out
    meta = json.loads((tmp_path / "ecmwf" / "2026120800" / "meta.json").read_text())
    assert "origin" in meta["source"]


def test_ecmwf_fails_when_every_server_fails(small, tmp_path):
    http = FailingText(two_servers(), "https://example.invalid/")
    roots = [("aws", ROOT), ("origin", ROOT + "-b")]
    assert fetch.main(["--out", str(tmp_path), "--workers", "3", "--model", "ecmwf"], http=http, now=NOW, roots=roots) != 0


def test_probe_reports_a_warning_not_a_problem_when_the_second_server_works(small, tmp_path, capsys):
    http = FailingText(two_servers(), ROOT + "/")
    roots = [("aws", ROOT), ("origin", ROOT + "-b")]
    assert fetch.main(["--out", str(tmp_path), "--workers", "3", "--probe", "--model", "ecmwf"], http=http, now=NOW, roots=roots) == 0
    out = capsys.readouterr().out
    assert "WARNING: reading the indexes from aws failed" in out and "PROBLEM" not in out
