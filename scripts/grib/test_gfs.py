"""GFS path on SYNTHETIC files served from memory (synthetic.py)."""

from datetime import datetime, timezone

import numpy as np
import pytest

pytest.importorskip("eccodes")

import gfs  # noqa: E402
from crop import NX, NY, GridInfo  # noqa: E402
from decode import Decoded  # noqa: E402
from engine import DataError  # noqa: E402
from errors import PipelineError  # noqa: E402
from idx import SelectionError  # noqa: E402
from synthetic import FakeHttp, gfs_values, serve_gfs  # noqa: E402

RUN = datetime(2026, 12, 8, 0, tzinfo=timezone.utc)
AVAIL = datetime(2026, 12, 8, 4, 40, tzinfo=timezone.utc)
MAXH = 12
GRID = GridInfo(61, 61, 40.0, 30.0, 0.25, 0.25, False, False)


def test_hour_tables_match_the_plan():
    assert len(gfs.PRECIP_HOURS) == 200 and gfs.PRECIP_HOURS[:2] == [1, 2] and gfs.PRECIP_HOURS[119:122] == [120, 123, 126]
    assert len(gfs.PL_HOURS) == 88 and gfs.PL_HOURS[0] == 3 and gfs.PL_HOURS[55] == 168 and gfs.PL_HOURS[56] == 174 and gfs.PL_HOURS[-1] == 360
    assert set(gfs.PL_HOURS) <= set(gfs.PRECIP_HOURS)  # every freezing-level hour is a native hour


def test_file_url_layout():
    assert gfs.file_url(RUN, 3) == "https://noaa-gfs-bdp-pds.s3.amazonaws.com/gfs.20261208/00/atmos/gfs.t00z.pgrb2.0p25.f003"


def test_candidate_runs_are_00_and_12_newest_first():
    c = gfs.candidate_runs(datetime(2026, 12, 8, 13, 30, tzinfo=timezone.utc), 3)
    assert [r.strftime("%Y%m%d%H") for r in c] == ["2026120812", "2026120800", "2026120712"]


def test_find_complete_run_uses_the_last_file_and_its_last_modified():
    http = serve_gfs(RUN, MAXH, avail=AVAIL)
    now = datetime(2026, 12, 8, 6, 0, tzinfo=timezone.utc)
    run, available = gfs.find_complete_run(http, now, max_hour=MAXH)
    assert run == RUN and available == AVAIL
    # the 12z run is not there: asked at 13:00 it falls back to the 00z run
    run, _ = gfs.find_complete_run(http, datetime(2026, 12, 8, 13, 0, tzinfo=timezone.utc), max_hour=MAXH)
    assert run == RUN
    # a run whose last file is missing is not complete
    del http.files[gfs.file_url(RUN, MAXH) + ".idx"]
    assert gfs.find_complete_run(http, now, max_hour=MAXH) is None


def test_fetch_run_values():
    http = serve_gfs(RUN, MAXH)
    data = gfs.fetch_run(http, RUN, AVAIL, workers=3, max_hour=MAXH)
    assert list(data.vars["precip_acc"].hours) == list(range(1, 13))
    assert list(data.vars["t850"].hours) == [3, 6, 9, 12]
    assert data.vars["precip_acc"].data.shape == (12, NY, NX)
    # cell (row 0, col 0) = lat 37.0, lon 32.5
    precip_fn, cpofp_fn = gfs_values(12)
    p12 = float(precip_fn(np.array(37.0), np.array(32.5)))
    assert data.vars["precip_acc"].data[11, 0, 0] == pytest.approx(p12, rel=1e-4)
    # snow: every interval's APCP increment times that cell's frozen fraction; the fraction is constant in time here
    frac = float(cpofp_fn(np.array(37.0), np.array(32.5))) / 100
    assert data.vars["snow_acc"].data[11, 0, 0] == pytest.approx(p12 * frac, rel=1e-3)
    assert data.vars["snow_acc"].data[2, 0, 0] == pytest.approx(float(gfs_values(3)[0](np.array(37.0), np.array(32.5))) * frac, rel=1e-3)
    assert data.vars["t850"].unit == "C" and data.vars["t850"].data[0, 20, 10] == pytest.approx(270.0 - 273.15 - (37.0 - 5.0 - 33.0) * 0.1, abs=0.5)
    assert data.vars["gh850"].data[0, 0, 0] == pytest.approx(1470.0, rel=1e-5)
    assert data.vars["hgt0c"].hours == [3, 6, 9, 12]
    assert data.notes["precip_with_missing_cpofp_cells"] == 0
    assert 20 <= data.notes["cpofp_raw_min"] <= data.notes["cpofp_raw_max"] <= 80
    assert "APCP:surface:0-3 hour acc fcst" in " ".join(data.log)
    assert set(data.decoded) >= {"apcp", "cpofp", "t850", "gh850", "hgt0c"}


def test_range_requests_never_ask_for_whole_files():
    http = serve_gfs(RUN, MAXH)
    gfs.fetch_run(http, RUN, AVAIL, workers=2, max_hour=MAXH)
    assert http.range_requests and all(off >= 0 for _, off, _ in http.range_requests)


def test_missing_field_in_the_index_fails_closed():
    http = serve_gfs(RUN, MAXH, drop={"CPOFP"})
    with pytest.raises(SelectionError, match="CPOFP"):
        gfs.fetch_run(http, RUN, AVAIL, workers=2, max_hour=MAXH)
    http = serve_gfs(RUN, MAXH, drop={"APCP"})
    with pytest.raises(SelectionError, match="APCP"):
        gfs.fetch_run(http, RUN, AVAIL, workers=2, max_hour=MAXH)


def test_wrong_units_fail_closed():
    http = serve_gfs(RUN, MAXH, bad_units=True)  # TMP lines carry geopotential-height messages (units m)
    with pytest.raises(DataError, match="units"):
        gfs.fetch_run(http, RUN, AVAIL, workers=2, max_hour=MAXH)


def test_a_truncated_message_fails_closed():
    http = serve_gfs(RUN, MAXH)
    url = gfs.file_url(RUN, 6)
    http.files[url] = http.files[url][:-200]  # the last message in the file is cut short
    with pytest.raises(PipelineError):
        gfs.fetch_run(http, RUN, AVAIL, workers=2, max_hour=MAXH)



def _decoded(values, **keys):
    base = {"units": "kg m**-2", "stepType": "accum", "stepUnits": 1, "startStep": 0, "endStep": 0}
    base.update(keys)
    return Decoded(values=np.asarray(values, dtype=np.float32), keys=base, grid=GRID, nbytes=1)


def _results(precip_by_hour, cpofp_by_hour, hours):
    res = {}
    for h in hours:
        res[("apcp", h, 0)] = _decoded(precip_by_hour(h))
        res[("cpofp", h)] = _decoded(cpofp_by_hour(h))
    for h in [x for x in gfs.PL_HOURS if x <= max(hours)]:
        for lev in gfs.PRESSURE_LEVELS_HPA:
            res[(f"t{lev}", h)] = _decoded(np.full((NY, NX), 273.15, dtype=np.float32))
            res[(f"gh{lev}", h)] = _decoded(np.full((NY, NX), 1000.0, dtype=np.float32))
    return res


def full(v):
    return np.full((NY, NX), v, dtype=np.float32)


def test_assemble_clamps_the_fraction_sentinel_and_uses_increments():
    # constant 1 mm/h; the frozen fraction is -50 (a "no precipitation" sentinel is clamped to 0) in the first hour, 50 after
    res = _results(lambda h: full(h * 1.0), lambda h: full(-50.0 if h == 1 else 50.0), range(1, 7))
    out, notes = gfs.assemble(res, max_hour=6)
    assert out["precip_acc"].data[5, 0, 0] == pytest.approx(6.0)
    assert out["snow_acc"].data[0, 0, 0] == pytest.approx(0.0)
    assert out["snow_acc"].data[5, 0, 0] == pytest.approx(2.5)  # 5 intervals x 1 mm x 50 %
    assert notes["cpofp_raw_min"] == -50.0


def test_assemble_leaves_snow_unknown_where_precip_has_no_fraction():
    res = _results(lambda h: full(h * 1.0), lambda h: np.where(np.arange(NX)[None, :] == 0, np.nan, 50.0) * np.ones((NY, NX)), range(1, 7))
    out, notes = gfs.assemble(res, max_hour=6)
    assert np.isnan(out["snow_acc"].data[:, :, 0]).all()
    assert np.isfinite(out["snow_acc"].data[:, :, 1]).all()
    assert notes["precip_with_missing_cpofp_cells"] == NY * 6


def test_assemble_no_precip_means_no_snow_even_without_a_fraction():
    res = _results(lambda h: full(0.0), lambda h: full(np.nan), range(1, 7))
    out, _ = gfs.assemble(res, max_hour=6)
    assert (out["snow_acc"].data == 0).all()


def test_assemble_rejects_non_monotonic_accumulation():
    res = _results(lambda h: full(10.0 - h), lambda h: full(50.0), range(1, 7))
    with pytest.raises(DataError, match="not monotonic"):
        gfs.assemble(res, max_hour=6)


def test_assemble_clamps_tiny_decreases():
    res = _results(lambda h: full(5.0 if h < 3 else 4.98), lambda h: full(50.0), range(1, 7))
    out, _ = gfs.assemble(res, max_hour=6)
    assert (np.diff(out["precip_acc"].data[:, 0, 0]) >= 0).all()


def test_assemble_rejects_disagreeing_apcp_duplicates():
    res = _results(lambda h: full(h * 1.0), lambda h: full(50.0), range(1, 7))
    res[("apcp", 3, 1)] = _decoded(full(99.0))
    with pytest.raises(DataError, match="disagree"):
        gfs.assemble(res, max_hour=6)
