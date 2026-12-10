"""fetch.py with the optional GEM and ICON models: opt-in, failure isolation, exit codes, status file, probes. SYNTHETIC data."""

import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

pytest.importorskip("eccodes")

import ecmwf_open  # noqa: E402
import fetch  # noqa: E402
import gem  # noqa: E402
import gfs  # noqa: E402
import icon  # noqa: E402
from synthetic import FakeHttp, serve_ecmwf, serve_gfs  # noqa: E402
from synthetic_nwp import GEM_REGION, build_gem_tree, build_icon_tree  # noqa: E402

RUN = datetime(2026, 12, 8, 0, tzinfo=timezone.utc)
NOW = datetime(2026, 12, 8, 9, 0, tzinfo=timezone.utc)
AVAIL = datetime(2026, 12, 8, 5, 30, tzinfo=timezone.utc)
ECMWF_ROOT = "https://example.invalid/ecmwf"
ROOTS = [("test", ECMWF_ROOT)]
GEM_ROOT = "https://dd.weather.gc.ca/20261208/WXO-DD/model_gdps/15km"
GEM_HPFX = "https://hpfx.collab.science.gc.ca/20261208/WXO-DD/model_gdps/15km"
ICON_ROOT = "https://opendata.dwd.de/weather/nwp/icon/grib"


@pytest.fixture
def small(monkeypatch):
    monkeypatch.setattr(gfs, "PRECIP_HOURS", [1, 2, 3, 4, 5, 6])
    monkeypatch.setattr(gfs, "PL_HOURS", [3, 6])
    monkeypatch.setattr(ecmwf_open, "STEPS", [3, 6])
    for mod in (gem, icon):
        monkeypatch.setattr(mod, "PRECIP_HOURS", [3, 6])
        monkeypatch.setattr(mod, "PL_HOURS", [3, 6])
        monkeypatch.setattr(mod, "MAX_HOUR", 6)
    monkeypatch.setattr(gem, "GRID_NI", GEM_REGION["ni"])
    monkeypatch.setattr(gem, "GRID_NJ", GEM_REGION["nj"])


def world(gem_root=GEM_ROOT, with_gem=True, with_icon=True, **icon_kw) -> FakeHttp:
    h = serve_gfs(RUN, 6, avail=AVAIL)
    e = serve_ecmwf(RUN, 6, root=ECMWF_ROOT, avail=AVAIL)
    h.files.update(e.files)
    h.last_modified.update(e.last_modified)
    if with_gem:
        build_gem_tree(RUN, gem_root, [3, 6], [3, 6], last_hour=6, avail=AVAIL, http=h)
    if with_icon:
        build_icon_tree(RUN, ICON_ROOT, hours=[3, 6], pl_hours=[3, 6], last_hour=6, avail=AVAIL, http=h, **icon_kw)
    return h


def run_main(tmp_path: Path, *argv: str, http=None) -> int:
    return fetch.main(["--out", str(tmp_path), "--workers", "3", *argv], http=http or world(), now=NOW, roots=ROOTS)


def status(tmp_path: Path, name="fetch-status.json") -> dict:
    return json.loads((tmp_path / name).read_text())


ALL = ("--model", "gfs", "--model", "ecmwf", "--model", "gem", "--model", "icon")


def test_gem_and_icon_are_opt_in(small, tmp_path):
    assert run_main(tmp_path) == 0
    assert (tmp_path / "gfs" / "2026120800" / "meta.json").exists() and (tmp_path / "ecmwf" / "2026120800" / "meta.json").exists()
    assert not (tmp_path / "gem").exists() and not (tmp_path / "icon").exists()
    assert set(status(tmp_path)["models"]) == {"gfs", "ecmwf"}


def test_all_four_models_are_written_with_their_layers(small, tmp_path):
    assert run_main(tmp_path, *ALL) == 0
    for model in ("gfs", "ecmwf", "gem", "icon"):
        meta = json.loads((tmp_path / model / "2026120800" / "meta.json").read_text())
        assert meta["model"] == model and meta["layers"] == ["snow", "rain"] and "snow_acc" in meta["vars"]
        assert meta["grid"]["ny"] == 39 and meta["grid"]["nx"] == 31
    assert json.loads((tmp_path / "gem" / "2026120800" / "meta.json").read_text())["notes"]["grid_method"].startswith("bilinear")
    st = status(tmp_path)
    assert st["exit"] == 0 and {m: s["status"] for m, s in st["models"].items()} == {"gfs": "written", "ecmwf": "written", "gem": "written", "icon": "written"}
    assert st["models"]["gem"]["optional"] and not st["models"]["gfs"]["optional"]


def test_a_rain_only_model_is_written_without_snow(small, tmp_path):
    http = world(with_gem=False, snow="none")
    build_gem_tree(RUN, GEM_ROOT, [3, 6], [3, 6], last_hour=6, avail=AVAIL, http=http, snow=False, decoys=())
    assert run_main(tmp_path, *ALL, http=http) == 0
    for model in ("gem", "icon"):
        meta = json.loads((tmp_path / model / "2026120800" / "meta.json").read_text())
        assert meta["layers"] == ["rain"] and "snow_acc" not in meta["vars"] and "precip_acc" in meta["vars"]


def test_a_failing_optional_model_does_not_stop_the_required_ones_and_exits_3(small, tmp_path, capsys):
    http = world(snow="gsp-only")  # ICON: half a snowfall -> fails closed
    assert run_main(tmp_path, *ALL, http=http) == fetch.EXIT_OPTIONAL_FAILED == 3
    assert (tmp_path / "gfs" / "2026120800" / "meta.json").exists() and (tmp_path / "ecmwf" / "2026120800" / "meta.json").exists()
    assert (tmp_path / "gem" / "2026120800" / "meta.json").exists() and not (tmp_path / "icon").exists()
    cap = capsys.readouterr()
    assert "icon: failed, nothing written" in cap.err and "FAILED icon (optional, the others are unaffected)" in cap.out
    st = status(tmp_path)
    assert st["exit"] == 3 and st["models"]["icon"]["status"] == "failed" and "only one of snow_gsp / snow_con" in st["models"]["icon"]["error"]


def test_optional_models_that_are_not_there_at_all_fail_softly(small, tmp_path):
    assert run_main(tmp_path, *ALL, http=world(with_gem=False, with_icon=False)) == 3
    assert (tmp_path / "gfs" / "2026120800").exists() and (tmp_path / "ecmwf" / "2026120800").exists()
    st = status(tmp_path)["models"]
    assert "no complete GEM run" in st["gem"]["error"] and "no directory with run folders" in st["icon"]["error"]


def test_a_bug_in_an_optional_model_is_contained_but_a_bug_in_a_required_one_is_not(small, tmp_path, monkeypatch):
    monkeypatch.setattr(icon, "fetch_run", lambda *a, **k: {}["boom"])
    assert run_main(tmp_path, *ALL) == 3
    assert status(tmp_path)["models"]["icon"]["error"].startswith("KeyError")
    assert (tmp_path / "gem" / "2026120800").exists()
    monkeypatch.setattr(gfs, "fetch_run", lambda *a, **k: {}["boom"])
    with pytest.raises(KeyError):
        run_main(tmp_path / "again", *ALL)


def test_a_required_failure_is_exit_1_even_when_an_optional_model_also_fails(small, tmp_path, capsys):
    http = world(with_icon=False)
    for u in [u for u in http.files if "gfs.t00z" in u and u.endswith(".idx")]:
        del http.files[u]
    assert run_main(tmp_path, *ALL, http=http) == 1
    assert (tmp_path / "ecmwf" / "2026120800").exists() and (tmp_path / "gem" / "2026120800").exists()
    st = status(tmp_path)
    assert st["exit"] == 1 and st["models"]["gfs"]["status"] == "failed" and st["models"]["icon"]["status"] == "failed"
    # only gfs failing (nothing optional involved) behaves as in Stage 1
    assert run_main(tmp_path / "b", http=http) == 1


def test_skip_if_not_newer_applies_to_the_new_models_too(small, tmp_path, capsys):
    http = world()
    assert run_main(tmp_path, *ALL, "--skip-if-not-newer", "gem=2026-12-08T00:00Z", "--skip-if-not-newer", "icon=2026-12-08T00:00Z", http=http) == 0
    out = capsys.readouterr().out
    assert "gem: nothing to do" in out and "icon: nothing to do" in out
    assert not (tmp_path / "gem").exists() and not (tmp_path / "icon").exists() and (tmp_path / "gfs" / "2026120800").exists()


def test_gem_falls_back_to_the_hpfx_mirror_when_the_main_server_keeps_failing(small, tmp_path, capsys):
    from net import FetchError

    http = world(with_gem=False)
    build_gem_tree(RUN, GEM_ROOT, [3, 6], [3, 6], last_hour=6, avail=AVAIL, http=http)
    build_gem_tree(RUN, GEM_HPFX, [3, 6], [3, 6], last_hour=6, avail=AVAIL, http=http)

    class FailingDd:
        """Every whole-file GET from the main server fails like a server that keeps answering HTTP 503."""

        stats = None

        def __init__(self, inner):
            self.inner = inner

        def head(self, url):
            return self.inner.head(url)

        def get_text(self, url):
            return self.inner.get_text(url)

        def get_range(self, url, offset, length):
            return self.inner.get_range(url, offset, length)

        def get_file(self, url, max_bytes):
            if url.startswith("https://dd.weather.gc.ca/"):
                raise FetchError(f"GET {url} failed after 6 attempts (HTTP 503)")
            return self.inner.get_file(url, max_bytes)

    assert fetch.main(["--out", str(tmp_path), "--workers", "3", "--model", "gem"], http=FailingDd(http), now=NOW, roots=ROOTS) == 0
    out = capsys.readouterr().out
    assert "reading dd/20261208 failed" in out and "trying hpfx/20261208" in out
    assert "hpfx" in json.loads((tmp_path / "gem" / "2026120800" / "meta.json").read_text())["source"]


def test_full_hour_tables_for_gem_and_icon(tmp_path, monkeypatch):
    """The real hour tables: every chunk end hour is present for both models (what the TS reader requires)."""
    monkeypatch.setattr(gem, "GRID_NI", GEM_REGION["ni"])
    monkeypatch.setattr(gem, "GRID_NJ", GEM_REGION["nj"])
    http = FakeHttp()
    build_gem_tree(RUN, GEM_ROOT, gem.PRECIP_HOURS, gem.PL_HOURS, last_hour=240, avail=AVAIL, http=http, decoys=())
    build_icon_tree(RUN, ICON_ROOT, hours=icon.PRECIP_HOURS, pl_hours=icon.PL_HOURS, last_hour=180, avail=AVAIL, http=http)
    assert fetch.main(["--out", str(tmp_path), "--workers", "8", "--model", "gem", "--model", "icon"], http=http, now=NOW, roots=ROOTS) == 0
    chunk_ends = lambda top: [h for h in list(range(3, 169, 3)) + list(range(174, 361, 6)) if h <= top]  # noqa: E731
    for model, top, n_precip in (("gem", 240, 80), ("icon", 180, 60)):
        meta = json.loads((tmp_path / model / "2026120800" / "meta.json").read_text())
        for var in ("precip_acc", "snow_acc", "t1000", "t925", "t850", "t700", "gh1000", "gh925", "gh850", "gh700"):
            assert set(chunk_ends(top)) <= set(meta["vars"][var]["hours"]), (model, var)
        assert len(meta["vars"]["precip_acc"]["hours"]) == n_precip


# --------------------------------------------------------------------------- probes


def test_probe_reports_gem_and_icon_and_writes_samples_but_no_run_files(small, tmp_path, capsys):
    assert run_main(tmp_path, "--probe", *ALL) == 0
    out = capsys.readouterr().out
    assert "== Canada GEM" in out and "== DWD ICON global" in out
    assert "discovery: precip=('SynthPrecipAccum', 'Sfc')" in out and "decoded precip 6 h" in out and "identity check OK (precip 6 h)" in out
    assert "candidate 20261208T00Z_MSC_GDPS_SynthPrecipRate_Sfc" in out  # decoys are decoded too, so the report says what they are
    assert "decoded fi850 6 h" in out and "decoded snow_con 6 h" in out
    assert "retention: TOT_PREC run ids" in out and "ICON grid: 30000 cells" in out
    assert "coverage: every needed parameter, level and hour is listed" in out
    probe = tmp_path / "probe"
    assert (probe / "report.txt").exists() and (probe / "report-gem.txt").exists() and (probe / "report-icon.txt").exists()
    assert (probe / "samples").is_dir() and any((probe / "samples").iterdir())
    assert not (tmp_path / "gem" / "2026120800").exists() and not (tmp_path / "icon" / "2026120800").exists()
    assert json.loads((probe / "result.json").read_text()) == {"gfs": True, "ecmwf": True, "gem": True, "icon": True}


def test_probe_problems_in_optional_models_exit_3_and_leave_the_required_reports_ok(small, tmp_path, capsys):
    http = world(snow="gsp-only")
    assert run_main(tmp_path, "--probe", *ALL, http=http) == 3
    out = capsys.readouterr().out
    assert "PROBLEM: resolve_run: ICON: only one of snow_gsp / snow_con" in out
    res = json.loads((tmp_path / "probe" / "result.json").read_text())
    assert res["gfs"] and res["ecmwf"] and res["gem"] and not res["icon"]
    assert status(tmp_path, "probe/probe-status.json")["exit"] == 3


def test_probe_in_two_steps_keeps_both_reports(small, tmp_path):
    assert run_main(tmp_path, "--probe", "--model", "gfs", "--model", "ecmwf") == 0
    assert run_main(tmp_path, "--probe", "--model", "gem", "--model", "icon") == 0
    text = (tmp_path / "probe" / "report.txt").read_text()
    assert text.index("== GFS") < text.index("== ECMWF") < text.index("== Canada GEM") < text.index("== DWD ICON")
    assert json.loads((tmp_path / "probe" / "result.json").read_text()) == {"gfs": True, "ecmwf": True, "gem": True, "icon": True}
    # the status file is merged the same way (the workflow reads it for its summary)
    assert set(status(tmp_path, "probe/probe-status.json")["models"]) == {"gfs", "ecmwf", "gem", "icon"}


def test_fetch_status_is_merged_across_calls(small, tmp_path):
    assert run_main(tmp_path, "--model", "gfs", "--model", "ecmwf") == 0
    assert run_main(tmp_path, "--model", "gem") == 0
    st = status(tmp_path)
    assert set(st["models"]) == {"gfs", "ecmwf", "gem"} and st["exit"] == 0


def test_probe_says_what_it_saw_when_the_layout_is_unrecognisable(small, tmp_path, capsys):
    http = FakeHttp()
    from synthetic_nwp import listing_html

    http.files[f"{GEM_ROOT}/00/006/"] = listing_html(["MSC_NEWNAME_Precip_Sfc_PT006H.grib2", "readme.txt"])
    assert run_main(tmp_path, "--probe", "--model", "gem", "--model", "icon", http=http) == 3
    out = capsys.readouterr().out
    assert "first entries (the pattern may have changed): ['MSC_NEWNAME_Precip_Sfc_PT006H.grib2', 'readme.txt']" in out
    assert "no run directory with files matching the documented GEM name pattern" in out
    assert "no directory with run folders" in out
