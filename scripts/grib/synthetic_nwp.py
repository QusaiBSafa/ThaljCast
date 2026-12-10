"""SYNTHETIC GEM and ICON file trees for tests: GRIB2 messages built with ecCodes' own samples, served from memory with
directory listings. Nothing here is a recording of a real MSC or DWD file, and the file and directory NAMES below are
the tests' own stand-ins for names that the first probe run has to discover (docs/direct-pipeline-stage2-icon-gem.md,
sections 2 and 3: most of them are ASSUMED). The code under test must work from the listing, not from these names.
"""

from __future__ import annotations

import bz2
from datetime import datetime

import numpy as np

from listing import parse_listing
from synthetic import FakeHttp, gfs_height, gfs_temp_k, grid_field, make_message

# A small 0.15 degree regional grid standing in for GEM's 2400 x 1201 global one (tests patch gem.GRID_NI/NJ to it).
GEM_REGION = dict(ni=80, nj=100, lat_first=39.0, lon_first=30.0, di=0.15, dj=0.15)
PL_LEVELS = [1000, 925, 850, 700]


def listing_html(names: list[str]) -> bytes:
    """An Apache-style index page: sort links and a parent link first, then the entries."""
    rows = "".join(f'<tr><td><a href="{n}">{n}</a></td><td>2026-12-08 05:30</td><td>2.1M</td></tr>\n' for n in names)
    return (
        '<html><head><title>Index of /x</title></head><body><h1>Index of /x</h1><table>'
        '<tr><th><a href="?C=N;O=D">Name</a></th><th><a href="?C=M;O=A">Last modified</a></th></tr>'
        '<tr><td><a href="/">Parent Directory</a></td></tr>\n' + rows + "</table></body></html>"
    ).encode()


# --------------------------------------------------------------------------- GEM


def gem_precip_mm(h: int):
    """Linear in lat/lon so that bilinear interpolation reproduces it exactly: the tests compare to this formula."""
    return lambda la, lo: h * 0.1 * (1.0 + 0.02 * la + 0.01 * lo)


def build_gem_tree(
    run: datetime,
    root: str,
    hours: list[int],
    pl_hours: list[int],
    *,
    last_hour: int,
    avail: datetime | None = None,
    snow: bool = True,
    var_precip: str = "SynthPrecipAccum",
    var_snow: str = "SynthSnowfallWE",
    decoys: tuple[str, ...] = ("SynthPrecipRate", "SynthSnowDepth", "SynthConvPrecip"),
    precip_units_param: int | None = 228228,  # kg m**-2, accumulated; None = leave the sample default
    precip_unnamed: bool = False,
    snow_scale: float = 0.4,
    precip_start: int = 0,
    precip_fn=gem_precip_mm,
    drop: set[tuple[str, int]] | None = None,
    grid: dict = GEM_REGION,
    http: FakeHttp | None = None,
) -> FakeHttp:
    """Files `{root}/{HH}/{hhh}/{YYYYMMDD}T{HH}Z_MSC_GDPS_{VAR}_{LVL}_LatLon0.15_PT{hhh}H.grib2` + a listing per hour directory."""
    from gem import file_name, hour_dir, pl_level

    http = http or FakeHttp()
    drop = drop or set()
    all_hours = sorted(set(hours) | set(pl_hours) | {last_hour})
    for h in all_hours:
        names: list[str] = parse_listing(http.files[f"{hour_dir(root, run, h)}/"].decode()) if f"{hour_dir(root, run, h)}/" in http.files else []

        def put(var: str, lvl: str, buf: bytes) -> None:
            n = file_name(run, var, lvl, h)
            names.append(n)
            url = f"{hour_dir(root, run, h)}/{n}"
            http.files[url] = buf
            if avail:
                http.last_modified[url] = avail

        if h in hours or h == last_hour:
            if ("precip", h) not in drop:
                put(var_precip, "Sfc", make_message(param_id=precip_units_param, unnamed_parameter=precip_unnamed, step_type="accum", start=precip_start, end=h, values=grid_field(precip_fn(h), grid), grid=grid))
            if snow and ("snow", h) not in drop:
                put(var_snow, "Sfc", make_message(param_id=228144, step_type="accum", start=0, end=h, values=grid_field(lambda la, lo, h=h: precip_fn(h)(la, lo) * snow_scale, grid), grid=grid))
            for d in decoys:
                put(d, "Sfc", make_message(param_id=228228, step_type="accum", start=0, end=h, values=grid_field(lambda la, lo: la * 0 + 1.0, grid), grid=grid))
        if h in pl_hours or h == last_hour:
            for lev in PL_LEVELS:
                put("AirTemp", pl_level(lev), make_message(short_name="t", levtype="pl", level=lev, end=h, values=grid_field(lambda la, lo, lev=lev: la * 0 + gfs_temp_k(lev) - (la - 33.0) * 0.1, grid), grid=grid))
                put("GeopotentialHeight", pl_level(lev), make_message(short_name="gh", levtype="pl", level=lev, end=h, values=grid_field(lambda la, lo, lev=lev: la * 0 + gfs_height(lev), grid), grid=grid))
        http.files[f"{hour_dir(root, run, h)}/"] = listing_html(names)
    return http


# --------------------------------------------------------------------------- ICON

ICON_NCELLS = 30000


def icon_cells(n: int = ICON_NCELLS, seed: int = 7):
    """Random cell centres over 20..45 N, 25..50 E (degrees)."""
    rng = np.random.default_rng(seed)
    return rng.uniform(20.0, 45.0, n), rng.uniform(25.0, 50.0, n)


def make_unstructured_message(
    values: np.ndarray,
    *,
    param_id: int | None = None,
    short_name: str | None = None,
    levtype: str = "sfc",
    level: int | None = None,
    step_type: str = "instant",
    start: int = 0,
    end: int = 0,
    uuid: str | None = "0123456789abcdef0123456789abcdef",
    units_override: str | None = None,
) -> bytes:
    """A GRIB2 message on an unstructured grid (template 3.101, like ICON's native grid): one value per cell, no coordinates."""
    import eccodes as ec

    h = ec.codes_grib_new_from_samples("GRIB2")
    try:
        ec.codes_set(h, "gridType", "unstructured_grid")
        if uuid:
            ec.codes_set(h, "uuidOfHGrid", uuid)
        if param_id is not None:
            ec.codes_set(h, "paramId", param_id)
        if short_name is not None:
            ec.codes_set(h, "shortName", short_name)
        if levtype == "pl":
            ec.codes_set(h, "typeOfLevel", "isobaricInhPa")
            ec.codes_set(h, "level", level)
        else:
            ec.codes_set(h, "typeOfLevel", "surface")
        if step_type != "instant":
            ec.codes_set(h, "stepType", step_type)
            ec.codes_set(h, "startStep", start)
        ec.codes_set(h, "endStep", end)
        ec.codes_set(h, "numberOfDataPoints", int(values.size))
        ec.codes_set(h, "numberOfValues", int(values.size))
        ec.codes_set(h, "bitsPerValue", 24)
        ec.codes_set_values(h, np.asarray(values, dtype=np.float64))
        return ec.codes_get_message(h)
    finally:
        ec.codes_release(h)


def icon_precip_mm(h: int):
    """Linear in lat/lon (cell centres) so that the mean over a symmetric box is close to the target-point value."""
    return lambda la, lo: h * 0.1 * (1.0 + 0.02 * la + 0.01 * lo)


def build_icon_tree(
    run: datetime,
    root: str,
    *,
    hours: list[int],
    pl_hours: list[int],
    last_hour: int,
    avail: datetime | None = None,
    snow: str = "both",  # "both" | "none" | "gsp-only"
    compress: bool = False,
    cells: tuple[np.ndarray, np.ndarray] | None = None,
    uuid: str | None = "0123456789abcdef0123456789abcdef",
    msg_uuid: str | None = "0123456789abcdef0123456789abcdef",
    precip_fn=icon_precip_mm,
    precip_units_param: int = 228228,
    snow_scale: float = 0.4,
    precip_start: int = 0,
    drop: set[tuple[str, int]] | None = None,
    grid_run: datetime | None = None,
    clat_param: int = 162,  # radians in ecCodes' tables; the only angle unit that ecCodes' samples offer
    extra_params: tuple[str, ...] = ("T_2M", "TD_2M", "PMSL"),
    http: FakeHttp | None = None,
) -> FakeHttp:
    """SYNTHETIC tree in DWD's 2026 layout (VERIFIED by listing, the file CONTENT is assumed):
    {root}/p/{PARAM}/r/{YYYY-MM-DDTHH:00}/s/PT{hhh}H00M.grib2 and {root}/p/{PARAM}/lvt1/100/lv1/{PA}/r/{run}/s/... plus listings."""
    http = http or FakeHttp()
    drop = drop or set()
    clat, clon = cells if cells is not None else icon_cells()
    rf = run.strftime("%Y-%m-%dT%H:00")
    ext = ".grib2.bz2" if compress else ".grib2"
    listings: dict[str, list[str]] = {}  # directory url -> entries

    def add_entry(dir_url: str, name: str) -> None:
        entries = listings.setdefault(dir_url, [])
        if name not in entries:
            entries.append(name)

    def put_file(dir_url: str, name: str, buf: bytes) -> None:
        url = f"{dir_url}/{name}"
        http.files[url] = bz2.compress(buf) if compress else buf
        if avail:
            http.last_modified[url] = avail
        add_entry(dir_url, name)

    def register(parent_chain: list[str], leaf_dir: str) -> None:
        """Make every directory on the way from {root}/p/ down to `leaf_dir` appear in its parent's listing."""
        prev = f"{root}/p"
        for part in parent_chain:
            add_entry(prev, part + "/")
            prev = f"{prev}/{part}"
        assert prev == leaf_dir

    def surface(param: str, r: datetime = run) -> str:
        rfolder = r.strftime("%Y-%m-%dT%H:00")
        register([param, "r", rfolder, "s"], f"{root}/p/{param}/r/{rfolder}/s")
        return f"{root}/p/{param}/r/{rfolder}/s"

    def level(param: str, lev: int) -> str:
        chain = [param, "lvt1", "100", "lv1", str(lev * 100), "r", rf, "s"]
        register(chain, f"{root}/p/{param}/lvt1/100/lv1/{lev * 100}/r/{rf}/s")
        return f"{root}/p/{param}/lvt1/100/lv1/{lev * 100}/r/{rf}/s"

    def step(h: int) -> str:
        return f"PT{h:03d}H00M{ext}"

    grid = (clat, clon)
    for h in sorted(set(hours) | {last_hour}):
        if ("precip", h) not in drop:
            put_file(surface("TOT_PREC"), step(h), make_unstructured_message(precip_fn(h)(*grid), param_id=precip_units_param, step_type="accum", start=precip_start, end=h, uuid=msg_uuid))
        if snow != "none":
            for param, share in (("SNOW_GSP", 0.7), ("SNOW_CON", 0.3)):
                if snow == "gsp-only" and param == "SNOW_CON":
                    continue
                put_file(surface(param), step(h), make_unstructured_message(precip_fn(h)(*grid) * snow_scale * share, param_id=228144, step_type="accum", start=0, end=h, uuid=msg_uuid))
    for h in sorted(set(pl_hours) | {last_hour}):
        for lev in PL_LEVELS:
            put_file(level("T", lev), step(h), make_unstructured_message(gfs_temp_k(lev) - (clat - 33.0) * 0.1, param_id=130, levtype="pl", level=lev, end=h, uuid=msg_uuid))
            put_file(level("FI", lev), step(h), make_unstructured_message(np.full(clat.size, gfs_height(lev) * 9.80665), param_id=129, levtype="pl", level=lev, end=h, uuid=msg_uuid))
    gr = grid_run or run
    put_file(surface("CLAT", gr), step(0), make_unstructured_message(np.radians(clat), param_id=clat_param, uuid=uuid))
    put_file(surface("CLON", gr), step(0), make_unstructured_message(np.radians(clon), param_id=clat_param, uuid=uuid))
    for extra in extra_params:  # parameters we do not use still show up in the folder listing
        add_entry(f"{root}/p", extra + "/")

    for dir_url, entries in listings.items():
        http.files[f"{dir_url}/"] = listing_html(sorted(entries))
    http.files[f"{root}/"] = listing_html(["p/"])
    return http
