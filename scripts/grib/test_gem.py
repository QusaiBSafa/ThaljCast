"""GEM path on SYNTHETIC files served from memory (synthetic_nwp.py). The names in the synthetic tree are stand-ins: the real
ones are discovered at run time and printed by the probe."""

from datetime import datetime, timezone

import numpy as np
import pytest

pytest.importorskip("eccodes")

import gem  # noqa: E402
from crop import NX, NY, GridError  # noqa: E402
from engine import DataError  # noqa: E402
from errors import PipelineError  # noqa: E402
from net import NotFound  # noqa: E402
from regrid import target_lats, target_lons  # noqa: E402
from synthetic import FakeHttp, gfs_height, gfs_temp_k, make_message  # noqa: E402
from synthetic_nwp import GEM_REGION, build_gem_tree, gem_precip_mm  # noqa: E402

RUN = datetime(2026, 12, 8, 0, tzinfo=timezone.utc)
NOW = datetime(2026, 12, 8, 9, 0, tzinfo=timezone.utc)
AVAIL = datetime(2026, 12, 8, 5, 40, tzinfo=timezone.utc)
ROOT = "https://example.invalid/20261208/WXO-DD/model_gdps/15km"
BASES = [("dd", "https://example.invalid")]
LA, LO = np.meshgrid(target_lats(), target_lons(), indexing="ij")


@pytest.fixture
def small(monkeypatch):
    """A 2-hour run on a small synthetic 0.15 degree grid; test_hour_tables and test_real_size_grid use the real constants."""
    monkeypatch.setattr(gem, "PRECIP_HOURS", [3, 6])
    monkeypatch.setattr(gem, "PL_HOURS", [3, 6])
    monkeypatch.setattr(gem, "MAX_HOUR", 6)
    monkeypatch.setattr(gem, "GRID_NI", GEM_REGION["ni"])
    monkeypatch.setattr(gem, "GRID_NJ", GEM_REGION["nj"])


def tree(**kw) -> FakeHttp:
    return build_gem_tree(RUN, ROOT, [3, 6], [3, 6], last_hour=6, avail=AVAIL, **kw)


def find(http, **kw):
    return gem.find_complete_run(http, NOW, bases=BASES, **kw)


# --------------------------------------------------------------------------- constants and names


def test_hour_tables_match_the_investigation():
    assert len(gem.PRECIP_HOURS) == 80 and gem.PRECIP_HOURS[:3] == [3, 6, 9] and gem.PRECIP_HOURS[-1] == 240
    assert len(gem.PL_HOURS) == 68 and gem.PL_HOURS[55] == 168 and gem.PL_HOURS[56] == 174 and gem.PL_HOURS[-1] == 240
    assert set(gem.PL_HOURS) <= set(gem.PRECIP_HOURS)  # every freezing-level hour is a published precipitation hour
    assert gem.GRID_NI * gem.GRID_NJ == 2400 * 1201


def test_name_pattern_from_the_readme_example_parses_and_round_trips():
    n = "20250529T12Z_MSC_GDPS_GeopotentialHeight_IsbL-0350_LatLon0.15_PT018H.grib2"  # the example in the GDPS readme
    p = gem.parse_name(n)
    assert (p.ymd, p.hh, p.var, p.lvl, p.hour) == ("20250529", "12", "GeopotentialHeight", "IsbL-0350", 18)
    run = datetime(2025, 5, 29, 12, tzinfo=timezone.utc)
    assert gem.file_name(run, "GeopotentialHeight", gem.pl_level(350), 18) == n
    assert gem.parse_name("CMC_glb_APCP_SFC_0_latlon.15x.15_2025052912_P018.grib2") is None  # the removed old names


def test_roots_cover_today_dated_trees_and_the_mirror():
    names = [n for n, _ in gem.roots_for(RUN, NOW)]
    assert names == ["dd/today", "dd/20261208", "dd/20261209", "hpfx/20261208", "hpfx/20261209"]
    later = [n for n, _ in gem.roots_for(RUN, datetime(2026, 12, 9, 3, tzinfo=timezone.utc))]
    assert "dd/today" not in later  # today/ no longer holds yesterday's run
    assert dict(gem.roots_for(RUN, NOW))["dd/20261208"] == "https://dd.weather.gc.ca/20261208/WXO-DD/model_gdps/15km"


# --------------------------------------------------------------------------- discovery


def test_find_complete_run_reads_one_listing_and_the_last_modified(small):
    http = tree()
    got = find(http)
    assert got.run == RUN and got.root == ROOT and got.available_at == AVAIL
    assert got.tokens.precip == ("SynthPrecipAccum", "Sfc") and got.tokens.snow == ("SynthSnowfallWE", "Sfc")
    assert (got.tokens.t_var, got.tokens.gh_var) == ("AirTemp", "GeopotentialHeight")
    assert got.tokens.layers == ["snow", "rain"]
    # decoys (rate, depth, convective) were not mistaken for the fields
    assert all(d not in got.tokens.precip[0] + got.tokens.snow[0] for d in ("Rate", "Depth", "Conv"))


def test_run_found_in_the_dated_tree_of_the_next_day_or_on_the_mirror(small):
    nxt = "https://example.invalid/20261209/WXO-DD/model_gdps/15km"
    http = build_gem_tree(RUN, nxt, [3, 6], [3, 6], last_hour=6, avail=AVAIL)
    assert find(http).root == nxt
    mirror = [("dd", "https://nope.invalid"), ("hpfx", "https://mirror.invalid")]
    http = build_gem_tree(RUN, "https://mirror.invalid/20261208/WXO-DD/model_gdps/15km", [3, 6], [3, 6], last_hour=6, avail=AVAIL)
    got = gem.find_complete_run(http, NOW, bases=mirror)
    assert got.root_name == "hpfx/20261208"


def test_no_run_found_returns_none_and_an_unfinished_run_is_skipped(small):
    assert find(FakeHttp()) is None
    # the 12 UTC run of the previous day is complete, the newer 00 UTC run has no last-hour directory yet
    older = datetime(2026, 12, 7, 12, tzinfo=timezone.utc)
    http = build_gem_tree(older, "https://example.invalid/20261207/WXO-DD/model_gdps/15km", [3, 6], [3, 6], last_hour=6, avail=AVAIL)
    assert find(http).run == older


def test_listing_without_files_of_this_run_is_not_a_run(small):
    http = tree()
    other = datetime(2026, 12, 7, 0, tzinfo=timezone.utc)
    stale = build_gem_tree(other, ROOT, [6], [6], last_hour=6, avail=AVAIL)  # yesterday's files under today's directory name
    # replace today's last-hour listing by one that only names yesterday's files
    key = f"{gem.hour_dir(ROOT, RUN, 6)}/"
    http.files[key] = stale.files[f"{gem.hour_dir(ROOT, other, 6)}/"]
    assert find(http, only=RUN) is None


def test_no_snowfall_file_means_rain_layer_only_and_says_so(small):
    got = find(tree(snow=False, decoys=("SynthSnowDepth",)))
    assert got.tokens.snow is None and got.tokens.layers == ["rain"]
    assert "rain layer only" in got.tokens.notes[0] and "no native snowfall file" in got.tokens.notes[0]


def test_ambiguous_names_fail_closed_with_the_candidates_and_an_override_resolves_them(small, monkeypatch):
    http = tree()
    # a second plausible precipitation field
    extra = build_gem_tree(RUN, ROOT, [3, 6], [3, 6], last_hour=6, var_precip="SynthTotalPrecip", http=http)
    with pytest.raises(DataError, match=r"ambiguous precip file names.*SynthPrecipAccum.*SynthTotalPrecip"):
        find(extra)
    monkeypatch.setattr(gem, "NAME_OVERRIDES", {"precip": "SynthTotalPrecip"})
    assert find(extra).tokens.precip[0] == "SynthTotalPrecip"
    monkeypatch.setattr(gem, "NAME_OVERRIDES", {"precip": "DoesNotExist"})
    with pytest.raises(DataError, match="no such VAR token"):
        find(extra)


def test_missing_precipitation_or_pressure_levels_fail_closed(small):
    names = ["20261208T00Z_MSC_GDPS_AirTemp_IsbL-0850_LatLon0.15_PT006H.grib2"]
    with pytest.raises(DataError, match="no precipitation file"):
        gem.discover_tokens(names, 6)
    with pytest.raises(DataError, match="no file in the listing matches the documented name pattern"):
        gem.discover_tokens(["index.html", "something.grib2"], 6)
    http = tree()
    key = f"{gem.hour_dir(ROOT, RUN, 6)}/"
    html = http.files[key].decode()
    http.files[key] = "\n".join(l for l in html.split("\n") if "IsbL-0700" not in l).encode()
    with pytest.raises(DataError, match=r"lacks pressure levels \['IsbL-0700'\]"):
        find(http)


# --------------------------------------------------------------------------- fetching and assembling


def test_fetch_run_values_units_and_layers(small):
    http = tree()
    data = gem.fetch_run(http, find(http), workers=3)
    assert data.model == "gem" and data.run == RUN and data.available_at == AVAIL and data.layers == ["snow", "rain"]
    p = data.vars["precip_acc"]
    assert p.hours == [3, 6] and p.unit == "mm" and p.data.shape == (2, NY, NX)
    # linear synthetic field + bilinear = exact (to float32)
    assert np.allclose(p.data[1], gem_precip_mm(6)(LA, LO), atol=1e-4)
    assert np.allclose(data.vars["snow_acc"].data[0], gem_precip_mm(3)(LA, LO) * 0.4, atol=1e-4)
    assert data.vars["t850"].unit == "C" and np.allclose(data.vars["t850"].data[0], gfs_temp_k(850) - (LA - 33.0) * 0.1 - 273.15, atol=2e-3)
    assert data.vars["gh850"].unit == "m" and np.allclose(data.vars["gh850"].data[1], gfs_height(850))
    assert data.notes["grid_method"].startswith("bilinear") and data.notes["tokens"]["snow"] == ["SynthSnowfallWE", "Sfc"]
    assert set(data.decoded) >= {"precip", "snow", "t1000", "gh700"} and http.range_requests == []  # whole files, never ranges


def test_a_run_without_snowfall_has_no_snow_variable(small):
    http = tree(snow=False, decoys=())
    data = gem.fetch_run(http, find(http), workers=2)
    assert data.layers == ["rain"] and "snow_acc" not in data.vars and "precip_acc" in data.vars
    assert "rain layer only" in data.notes["snow"]


def test_wrong_units_fail_closed(small):
    http = tree(precip_units_param=228)  # tp in metres
    with pytest.raises(DataError, match="units 'm'"):
        gem.fetch_run(http, find(http), workers=2)


def test_accumulation_not_from_run_start_fails_closed(small):
    http = tree(precip_start=3)
    with pytest.raises(DataError, match="startStep 3"):
        gem.fetch_run(http, find(http), workers=2)


def test_non_monotonic_accumulation_fails_beyond_the_tolerance_and_is_clamped_within_it(small):
    big_drop = lambda h: (lambda la, lo: (la * 0 + 5.0) if h == 3 else (la * 0 + 1.0))  # noqa: E731
    http = tree(precip_fn=big_drop, snow=False, decoys=())
    with pytest.raises(DataError, match="accumulation decreases by 4.000"):
        gem.fetch_run(http, find(http), workers=2)
    noise = lambda h: (lambda la, lo: (la * 0 + 5.0) if h == 3 else (la * 0 + 4.9))  # noqa: E731  (0.1 mm < tolerance)
    http = tree(precip_fn=noise, snow=False, decoys=())
    data = gem.fetch_run(http, find(http), workers=2)
    assert np.allclose(data.vars["precip_acc"].data[1], 5.0)  # clamped, still non-decreasing


def test_snow_exceeding_precipitation_fails_closed(small):
    http = tree(snow_scale=1.5)
    with pytest.raises(DataError, match="snow_acc exceeds precip_acc"):
        gem.fetch_run(http, find(http), workers=2)


def test_a_missing_hour_is_an_error_not_a_gap(small):
    http = tree(drop={("precip", 3)})
    got = find(http)
    with pytest.raises(NotFound):
        gem.fetch_run(http, got, workers=2)


def test_truncated_file_is_rejected_by_the_decoder(small):
    http = tree()
    got = find(http)
    url = gem.file_url(ROOT, RUN, *got.tokens.precip, 3)
    http.files[url] = http.files[url][:-500]
    with pytest.raises(PipelineError, match="section 0 says|does not end with 7777"):
        gem.fetch_run(http, got, workers=2)


def test_a_grid_that_is_not_the_documented_one_is_rejected(small):
    other = dict(GEM_REGION, ni=60)
    buf = make_message(param_id=228228, step_type="accum", start=0, end=3, grid=other, values=np.zeros((other["nj"], other["ni"])))
    with pytest.raises(GridError, match="expected 80x100"):
        gem.decode_gem(buf)


def test_real_size_grid_2400_x_1201_decodes_and_interpolates():
    g = dict(ni=2400, nj=1201, lat_first=90.0, lon_first=0.0, di=0.15, dj=0.15)
    lats = 90.0 - np.arange(1201) * 0.15
    lons = np.arange(2400) * 0.15
    vals = 3.0 * lats[:, None] - 2.0 * lons[None, :] + 400.0
    d = gem.decode_gem(make_message(short_name="t", grid=g, values=vals, bits=24))
    assert d.values.shape == (NY, NX) and d.nan_count == 0
    assert np.allclose(d.values, 3.0 * LA - 2.0 * LO + 400.0, atol=0.01)  # 24-bit packing of a ~1000-wide range


def test_plain_accumulation_wins_over_its_period_variants(small):
    """The first real probe showed Precip-Accum next to Precip-Accum6h/12h/24h (SYNTHETIC stand-in names here)."""
    http = tree()
    for variant in ("SynthPrecipAccum6h", "SynthPrecipAccum12h", "SynthPrecipAccum24h"):
        build_gem_tree(RUN, ROOT, [3, 6], [3, 6], last_hour=6, var_precip=variant, http=http)
    assert find(http).tokens.precip[0] == "SynthPrecipAccum"
    # two unrelated plain names are still ambiguous (the existing fail-closed behaviour)
    other = tree()
    build_gem_tree(RUN, ROOT, [3, 6], [3, 6], last_hour=6, var_precip="SynthTotalPrecip", http=other)
    with pytest.raises(DataError, match="ambiguous precip"):
        find(other)


def test_precipitation_with_unnamed_units_is_accepted_but_snow_may_not_exceed_it(small):
    """The real Precip-Accum decodes with shortName/units "unknown" (paramId 0); SYNTHETIC reproduction."""
    http = tree(precip_unnamed=True)
    data = gem.fetch_run(http, find(http), workers=2)
    assert data.vars["precip_acc"].unit == "mm"
    # the guard that replaces the unit check: snow larger than total precipitation is rejected
    http2 = tree(precip_unnamed=True, snow_scale=3.0)  # snow three times the precipitation: the unit guess would be wrong
    with pytest.raises(DataError, match="snow_acc exceeds precip_acc"):
        gem.fetch_run(http2, find(http2), workers=2)
