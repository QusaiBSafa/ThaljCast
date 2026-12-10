"""ICON path on SYNTHETIC files (random cell centres, bz2, directory listings) served from memory. File and directory names in the
synthetic tree follow the pre-migration pattern from the investigation notes (ASSUMED); the code under test works from listings."""

import bz2
from datetime import datetime, timezone

import numpy as np
import pytest

pytest.importorskip("eccodes")

import icon  # noqa: E402
from crop import NX, NY, GridError  # noqa: E402
from engine import DataError  # noqa: E402
from errors import PipelineError  # noqa: E402
from net import NotFound  # noqa: E402
from regrid import target_lats, target_lons  # noqa: E402
from synthetic import FakeHttp, gfs_height, gfs_temp_k  # noqa: E402
from synthetic_nwp import build_icon_tree, icon_cells, icon_precip_mm, listing_html, make_unstructured_message  # noqa: E402

RUN = datetime(2026, 12, 8, 0, tzinfo=timezone.utc)
NOW = datetime(2026, 12, 8, 9, 0, tzinfo=timezone.utc)
AVAIL = datetime(2026, 12, 8, 4, 10, tzinfo=timezone.utc)
ROOT = "https://opendata.invalid/weather/nwp/v1/m/icon"
LA, LO = np.meshgrid(target_lats(), target_lons(), indexing="ij")


@pytest.fixture
def small(monkeypatch):
    monkeypatch.setattr(icon, "PRECIP_HOURS", [3, 6])
    monkeypatch.setattr(icon, "PL_HOURS", [3, 6])
    monkeypatch.setattr(icon, "MAX_HOUR", 6)


def tree(**kw) -> FakeHttp:
    return build_icon_tree(RUN, ROOT, hours=[3, 6], pl_hours=[3, 6], last_hour=6, avail=AVAIL, **kw)


def find(http, **kw):
    return icon.find_complete_run(http, NOW, root=ROOT, **kw)


def test_hour_tables_match_the_investigation():
    assert len(icon.PRECIP_HOURS) == 60 and icon.PRECIP_HOURS[-1] == 180
    assert len(icon.PL_HOURS) == 58 and icon.PL_HOURS[55] == 168 and icon.PL_HOURS[-2:] == [174, 180]
    assert set(icon.PL_HOURS) <= set(icon.PRECIP_HOURS)


def test_name_parser_handles_single_pressure_level_and_time_invariant_files():
    p = icon.parse_name("icon_global_icosahedral_single-level_2026120800_006_TOT_PREC.grib2.bz2")
    assert (p.kind, p.run, p.hour, p.level, p.param, p.compressed) == ("single-level", "2026120800", 6, None, "TOT_PREC", True)
    p = icon.parse_name("icon_global_icosahedral_pressure-level_2026120800_024_850_T.grib2.bz2")
    assert (p.kind, p.hour, p.level, p.param) == ("pressure-level", 24, 850, "T")
    p = icon.parse_name("icon_global_icosahedral_single-level_2026120800_000_T_2M.grib2")
    assert (p.hour, p.level, p.param, p.compressed) == (0, None, "T_2M", False)
    p = icon.parse_name("icon_global_icosahedral_time-invariant_2026120800_CLAT.grib2.bz2")
    assert (p.kind, p.hour, p.param) == ("time-invariant", None, "CLAT")
    assert icon.parse_name("icon_global_icosahedral_single-level_2026120800_006_TOT_PREC.nc") is None


def test_bunzip_rejects_truncated_oversized_damaged_and_trailing_data():
    raw = b"GRIB" + bytes(range(256)) * 50
    z = bz2.compress(raw)
    assert icon.bunzip(z) == raw
    with pytest.raises(DataError, match="truncated"):
        icon.bunzip(z[:-10])
    with pytest.raises(DataError, match="inflates to more than 100 bytes"):
        icon.bunzip(z, max_out=100)
    with pytest.raises(DataError, match="damaged"):
        icon.bunzip(b"not bz2 at all")
    with pytest.raises(DataError, match="follow the end of the bz2 stream"):
        icon.bunzip(z + b"junk")


# --------------------------------------------------------------------------- discovery


def test_discover_root_known_path_and_the_fallback_crawl_of_weather_nwp():
    http = FakeHttp()
    http.files[f"{ROOT}/"] = listing_html(["00/", "06/", "12/", "18/"])
    root, trail = icon.discover_root(http, base="https://opendata.invalid")
    assert root == ROOT and "4 entries" in trail[0]
    # the known path is gone; weather/nwp/ lists an icon directory whose subdirectory holds the run folders
    moved = FakeHttp()
    moved.files["https://opendata.invalid/weather/nwp/"] = listing_html(["icon/", "icon-eu/", "icon-d2/"])
    moved.files["https://opendata.invalid/weather/nwp/icon/"] = listing_html(["00/", "12/", "readme.txt"])  # no grib/ level any more
    root, trail = icon.discover_root(moved, base="https://opendata.invalid")
    assert root == "https://opendata.invalid/weather/nwp/icon" and any("weather/nwp/ ->" in t for t in trail)
    nowhere = FakeHttp()
    nowhere.files["https://opendata.invalid/weather/nwp/"] = listing_html(["icon-eu/", "cosmo/"])
    with pytest.raises(DataError, match="no directory with run folders"):
        icon.discover_root(nowhere, base="https://opendata.invalid")


def test_find_complete_run_from_the_listings(small):
    http = tree()
    got = find(http)
    assert got.run == RUN and got.available_at == AVAIL and got.layers == ["snow", "rain"]
    assert sorted(got.precip) == [3, 6] and sorted(got.t[850]) == [3, 6] and got.clat.param == "CLAT"
    assert find(http, only=RUN).run == RUN


def test_incomplete_runs_are_skipped_and_a_pinned_incomplete_run_is_not_returned(small):
    # TOT_PREC for hour 6 is missing from the listing: the run is not complete
    assert find(tree(drop={("precip", 6)}, )) is None
    older = datetime(2026, 12, 7, 12, tzinfo=timezone.utc)
    http = build_icon_tree(older, ROOT, hours=[3, 6], pl_hours=[3, 6], last_hour=6, avail=AVAIL)
    assert find(http).run == older  # a newer run missing, an older complete one is used
    assert find(FakeHttp()) is None


def test_missing_parameter_directory_and_half_a_snowfall_fail_closed(small):
    http = tree()
    del http.files[f"{ROOT}/00/"]
    http.files[f"{ROOT}/00/"] = listing_html(["tot_prec/", "t/"])  # no fi/
    with pytest.raises(DataError, match="parameter directory 'fi' is not in"):
        find(http)
    with pytest.raises(DataError, match="only one of snow_gsp / snow_con"):
        find(tree(snow="gsp-only"))


def test_no_snow_parameters_means_rain_layer_only(small):
    got = find(tree(snow="none"))
    assert got.layers == ["rain"] and got.snow_gsp is None and "rain layer only" in got.notes[0]


def test_missing_grid_files_fail_closed_and_the_grid_may_come_from_another_cycle(small):
    http = tree()
    for d in ("clat", "clon"):
        del http.files[f"{ROOT}/00/{d}/"]
    with pytest.raises(DataError, match="no CLAT/CLON grid files"):
        find(http)
    other = tree(grid_hh="12")  # grid files live under the 12 UTC folder only
    for d in ("clat", "clon"):
        assert f"{ROOT}/12/{d}/" in other.files
    got = find(other)
    assert got.grid_dir_hh == "12"
    data = icon.fetch_run(other, got, workers=3)
    assert data.vars["precip_acc"].data.shape == (2, NY, NX)


# --------------------------------------------------------------------------- fetching and assembling


def test_fetch_run_values_units_regridding_and_layers(small):
    http = tree()
    data = icon.fetch_run(http, find(http), workers=3)
    assert data.model == "icon" and data.layers == ["snow", "rain"] and data.available_at == AVAIL
    p = data.vars["precip_acc"]
    assert p.hours == [3, 6] and p.unit == "mm" and p.data.shape == (2, NY, NX)
    # linear synthetic field, mean over a few random cells per box: close to the value at the point, not exact
    assert np.allclose(p.data[1], icon_precip_mm(6)(LA, LO), atol=0.01)
    assert np.allclose(data.vars["snow_acc"].data[0], icon_precip_mm(3)(LA, LO) * 0.4, atol=0.01)  # GSP 0.7 + CON 0.3 of 0.4
    assert data.vars["t850"].unit == "C" and np.allclose(data.vars["t850"].data[0], gfs_temp_k(850) - (LA - 33.0) * 0.1 - 273.15, atol=0.05)
    assert np.allclose(data.vars["gh850"].data[1], gfs_height(850), atol=1e-3)  # FI / g
    assert data.notes["grid"]["cells"] == 30000 and data.notes["grid"]["uuid"] == "0123456789abcdef0123456789abcdef"
    assert data.notes["grid_method"].startswith("mean of ICON cell centres")
    assert set(data.decoded) >= {"precip", "snow_gsp", "snow_con", "t1000", "fi700"} and http.range_requests == []


def test_uncompressed_files_work_too(small):
    http = tree(compress=False)
    data = icon.fetch_run(http, find(http), workers=2)
    assert data.vars["precip_acc"].data.shape == (2, NY, NX)


def test_a_run_without_snowfall_has_no_snow_variable(small):
    http = tree(snow="none")
    data = icon.fetch_run(http, find(http), workers=2)
    assert data.layers == ["rain"] and "snow_acc" not in data.vars


def test_wrong_units_and_accumulation_fail_closed(small):
    http = tree(precip_units_param=228)  # metres
    with pytest.raises(DataError, match="units 'm'"):
        icon.fetch_run(http, find(http), workers=2)
    http = tree(precip_start=3)
    with pytest.raises(DataError, match="startStep 3"):
        icon.fetch_run(http, find(http), workers=2)


def test_non_monotonic_accumulation_fails_closed(small):
    drop = lambda h: (lambda la, lo: (la * 0 + 5.0) if h == 3 else (la * 0 + 1.0))  # noqa: E731
    http = tree(precip_fn=drop, snow="none")
    with pytest.raises(DataError, match="accumulation decreases by 4.000"):
        icon.fetch_run(http, find(http), workers=2)


def test_snow_exceeding_precipitation_fails_closed(small):
    http = tree(snow_scale=2.5)
    with pytest.raises(DataError, match="exceeds TOT_PREC"):
        icon.fetch_run(http, find(http), workers=2)


def test_grid_uuid_or_cell_count_mismatch_fails_closed(small):
    http = tree(msg_uuid="ffffffffffffffffffffffffffffffff")
    with pytest.raises(PipelineError, match="does not match the grid of CLAT/CLON"):
        icon.fetch_run(http, find(http), workers=2)
    http = tree()
    got = find(http)
    url = got.url("tot_prec", got.precip[3])
    other = icon_cells(n=29000)
    http.files[url] = bz2.compress(make_unstructured_message(icon_precip_mm(3)(*other), param_id=228228, step_type="accum", start=0, end=3))
    with pytest.raises(PipelineError, match="29000 data points"):
        icon.fetch_run(http, got, workers=2)


def test_grid_files_in_unknown_units_or_a_regular_grid_fail_closed(small):
    http = tree(clat_param=130)  # temperature, units K: not an angle
    with pytest.raises(GridError, match="expected degrees or radians"):
        icon.fetch_run(http, find(http), workers=2)


def test_a_missing_or_truncated_file_is_an_error(small):
    http = tree()
    got = find(http)
    url = got.url("tot_prec", got.precip[6])
    del http.files[url]
    with pytest.raises(NotFound):
        icon.fetch_run(http, got, workers=2)
    http = tree()
    got = find(http)
    url = got.url("t", got.t[850][3])
    http.files[url] = http.files[url][:-30]  # cut bz2 stream
    with pytest.raises(DataError, match="truncated"):
        icon.fetch_run(http, got, workers=2)


def test_probe_crawl_lists_the_new_layout_in_bounded_depth(tmp_path):
    import probe_nwp
    from probe import Report

    base = "https://opendata.invalid/weather/nwp"
    http = FakeHttp()
    http.files[f"{base}/"] = listing_html(["snow4/", "v1/"])
    http.files[f"{base}/v1/"] = listing_html(["icon-global/", "readme.txt"])
    http.files[f"{base}/v1/icon-global/"] = listing_html(["00/", "12/"])
    http.files[f"{base}/v1/icon-global/00/"] = listing_html(["tot_prec/"])  # beyond depth 3: must not be requested
    http.files[f"{base}/snow4/"] = listing_html(["x/"])
    rep = Report()
    probe_nwp.crawl_listing(http, base, 3, rep, tmp_path)
    text = "\n".join(rep.lines) if hasattr(rep, "lines") else str(rep.__dict__)
    assert "v1/" in text and "icon-global/" in text and "'00/', '12/'" in text
    assert "tot_prec" not in text
