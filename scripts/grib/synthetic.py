"""SYNTHETIC test data: GRIB2 messages built with ecCodes' own samples, and an in-memory HTTP server for them.

Nothing here is a recording of a real NOAA or ECMWF file. The messages carry the keys our decoder reads (grid,
step type, units, level) with the values the plan expects the real files to have, so the tests exercise our code
paths, not the real files' contents. The real files are only checked by the `--probe` run on GitHub Actions.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime

import numpy as np

from net import FetchError, HeadResult, NotFound

# A small regional grid that contains the ThaljCast domain; the geometry code is generic over origin/scan order.
REGION = dict(ni=61, nj=61, lat_first=40.0, lon_first=30.0, di=0.25, dj=0.25)


def _set_grid(h, g: dict, j_pos: bool = False, i_neg: bool = False) -> None:
    import eccodes as ec

    ec.codes_set(h, "Ni", g["ni"])
    ec.codes_set(h, "Nj", g["nj"])
    lat_last = g["lat_first"] + (g["nj"] - 1) * g["dj"] * (1 if j_pos else -1)
    lon_last = g["lon_first"] + (g["ni"] - 1) * g["di"] * (-1 if i_neg else 1)
    ec.codes_set(h, "latitudeOfFirstGridPointInDegrees", g["lat_first"])
    ec.codes_set(h, "longitudeOfFirstGridPointInDegrees", g["lon_first"])
    ec.codes_set(h, "latitudeOfLastGridPointInDegrees", lat_last)
    ec.codes_set(h, "longitudeOfLastGridPointInDegrees", lon_last)
    ec.codes_set(h, "iDirectionIncrementInDegrees", g["di"])
    ec.codes_set(h, "jDirectionIncrementInDegrees", g["dj"])
    ec.codes_set(h, "jScansPositively", 1 if j_pos else 0)
    ec.codes_set(h, "iScansNegatively", 1 if i_neg else 0)


def make_message(
    *,
    short_name: str | None = None,
    param_id: int | None = None,
    levtype: str = "sfc",
    level: int | None = None,
    step_type: str = "instant",
    start: int = 0,
    end: int = 0,
    values: np.ndarray | None = None,
    grid: dict = REGION,
    j_pos: bool = False,
    i_neg: bool = False,
    bits: int = 24,
    missing_where: np.ndarray | None = None,
    unnamed_parameter: bool = False,
) -> bytes:
    """One GRIB2 message. `values` has shape (nj, ni) in scan order (first row = first latitude of the grid)."""
    import eccodes as ec

    h = ec.codes_grib_new_from_samples("regular_ll_pl_grib2" if levtype == "pl" else "regular_ll_sfc_grib2")
    try:
        _set_grid(h, grid, j_pos, i_neg)
        if param_id is not None:
            ec.codes_set(h, "paramId", param_id)
        if short_name is not None:
            ec.codes_set(h, "shortName", short_name)
        if unnamed_parameter:  # a local-use parameter that ecCodes cannot name: paramId 0, shortName and units "unknown"
            for key, value in (("discipline", 0), ("parameterCategory", 1), ("parameterNumber", 254)):
                ec.codes_set(h, key, value)
        if levtype == "pl":
            ec.codes_set(h, "typeOfLevel", "isobaricInhPa")
            ec.codes_set(h, "level", level)
        else:
            ec.codes_set(h, "typeOfLevel", "surface")
        if step_type != "instant":
            ec.codes_set(h, "stepType", step_type)
            ec.codes_set(h, "startStep", start)
        ec.codes_set(h, "endStep", end)
        ec.codes_set(h, "bitsPerValue", bits)
        vals = np.zeros((grid["nj"], grid["ni"])) if values is None else np.asarray(values, dtype=np.float64)
        flat = vals.reshape(-1).copy()
        if missing_where is not None:
            ec.codes_set(h, "bitmapPresent", 1)
            ec.codes_set(h, "missingValue", 9.999e20)
            flat[missing_where.reshape(-1)] = 9.999e20
        ec.codes_set_values(h, flat)
        return ec.codes_get_message(h)
    finally:
        ec.codes_release(h)


def grid_field(fn, grid: dict = REGION) -> np.ndarray:
    """Array (nj, ni) of fn(lat, lon), rows in scan order (north to south for the default region)."""
    lats = grid["lat_first"] - np.arange(grid["nj"]) * grid["dj"]
    lons = grid["lon_first"] + np.arange(grid["ni"]) * grid["di"]
    la, lo = np.meshgrid(lats, lons, indexing="ij")
    return fn(la, lo)


# --------------------------------------------------------------------------- fake HTTP


@dataclass
class FakeHttp:
    files: dict[str, bytes] = field(default_factory=dict)
    last_modified: dict[str, datetime] = field(default_factory=dict)
    range_requests: list[tuple[str, int, int | None]] = field(default_factory=list)
    file_requests: list[str] = field(default_factory=list)
    stats: object | None = None

    def head(self, url: str) -> HeadResult:
        if url not in self.files:
            return HeadResult(404, {})
        lm = self.last_modified.get(url)
        headers = {"Content-Length": str(len(self.files[url]))}
        if lm:
            headers["Last-Modified"] = lm.strftime("%a, %d %b %Y %H:%M:%S GMT")
        return HeadResult(200, headers)

    def get_text(self, url: str) -> str:
        if url not in self.files:
            raise NotFound(f"GET {url}: HTTP 404")
        return self.files[url].decode("utf-8")

    def get_range(self, url: str, offset: int, length: int | None) -> bytes:
        if url not in self.files:
            raise NotFound(f"GET {url}: HTTP 404")
        self.range_requests.append((url, offset, length))
        data = self.files[url]
        return data[offset:] if length is None else data[offset : offset + length]

    def get_file(self, url: str, max_bytes: int) -> bytes:
        if url not in self.files:
            raise NotFound(f"GET {url}: HTTP 404")
        self.file_requests.append(url)
        data = self.files[url]
        if len(data) > max_bytes:
            raise FetchError(f"GET {url}: {len(data)} bytes exceeds the limit of {max_bytes} bytes")
        return data


# --------------------------------------------------------------------------- GFS-like files

PL_LEVELS = [1000, 925, 850, 700]


def gfs_values(h: int):
    """The synthetic truth the tests compare against (functions of lat, lon, hour)."""
    precip = lambda la, lo: (h * 0.1) * (1.0 + 0.5 * np.sin(la * 3.0) * np.cos(lo * 2.0))  # noqa: E731
    cpofp = lambda la, lo: 20.0 + 60.0 * (0.5 + 0.5 * np.sin(la + lo))  # noqa: E731  (20..80 %)
    return precip, cpofp


def gfs_temp_k(lev: int):
    return {1000: 281.0, 925: 277.0, 850: 270.0, 700: 261.0}[lev]


def gfs_height(lev: int):
    return {1000: 110.0, 925: 760.0, 850: 1470.0, 700: 3010.0}[lev]


def build_gfs_file(run: datetime, h: int, pl: bool, drop: set[str] | None = None, bad_units: bool = False) -> tuple[bytes, str]:
    """(file bytes, .idx text) of one synthetic gfs.tHHz.pgrb2.0p25.fFFF with APCP/CPOFP and optionally pressure levels."""
    drop = drop or set()
    date = run.strftime("%Y%m%d%H")
    precip, cpofp = gfs_values(h)
    msgs: list[tuple[str, str, str, bytes]] = []  # var, level, timerange, bytes

    # decoy: the 6-hour bucket accumulation, which is NOT the run total (it only covers the last <=6 hours)
    if h > 6:
        b0 = 6 * ((h - 1) // 6)
        msgs.append(("APCP", "surface", f"{b0}-{h} hour acc fcst", make_message(param_id=228228, step_type="accum", start=b0, end=h, values=grid_field(lambda la, lo: precip(la, lo) * 0.01))))
    if "APCP" not in drop:
        total = make_message(param_id=228228, step_type="accum", start=0, end=h, values=grid_field(precip))
        label = f"0-{h // 24} day acc fcst" if h % 24 == 0 else f"0-{h} hour acc fcst"
        msgs.append(("APCP", "surface", label, total))
        if h <= 6:  # for hours 1..6 both records read 0-N (plan section 2.1)
            msgs.append(("APCP", "surface", f"0-{h} hour acc fcst", total))
    if "CPOFP" not in drop:
        cp = make_message(short_name="cpofp", step_type="instant", end=h, values=grid_field(cpofp))
        msgs.append(("CPOFP", "surface", f"{h} hour fcst", cp))
    msgs.append(("CSNOW", "surface", f"{h} hour fcst", make_message(short_name="cpofp", end=h, values=grid_field(lambda la, lo: la * 0))))
    if pl:
        for lev in PL_LEVELS:
            t_units_msg = make_message(short_name="gh" if bad_units else "t", levtype="pl", level=lev, end=h, values=grid_field(lambda la, lo, lev=lev: la * 0 + gfs_temp_k(lev) - (la - 33.0) * 0.1))
            msgs.append(("TMP", f"{lev} mb", f"{h} hour fcst", t_units_msg))
            msgs.append(("HGT", f"{lev} mb", f"{h} hour fcst", make_message(short_name="gh", levtype="pl", level=lev, end=h, values=grid_field(lambda la, lo, lev=lev: la * 0 + gfs_height(lev)))))
        msgs.append(("HGT", "0C isotherm", f"{h} hour fcst", make_message(short_name="gh", levtype="sfc", end=h, values=grid_field(lambda la, lo: la * 0 + 2500.0))))
    body = b""
    lines = []
    for n, (var, level, tr, buf) in enumerate(msgs, start=1):
        lines.append(f"{n}:{len(body)}:d={date}:{var}:{level}:{tr}:")
        body += buf
    return body, "\n".join(lines) + "\n"


def serve_gfs(run: datetime, max_hour: int, avail: datetime | None = None, base: str | None = None, **kw) -> FakeHttp:
    import gfs

    base = base or gfs.BASE_URL
    http = FakeHttp()
    for h in [x for x in gfs.PRECIP_HOURS if x <= max_hour]:
        body, idx = build_gfs_file(run, h, pl=h in gfs.PL_HOURS, **kw)
        url = gfs.file_url(run, h, base)
        http.files[url], http.files[url + ".idx"] = body, idx.encode()
        if avail:
            http.last_modified[url + ".idx"] = avail
    return http


# --------------------------------------------------------------------------- ECMWF-like files


def ecmwf_precip_m(step: int):
    return lambda la, lo: (step * 0.0001) * (1.0 + 0.5 * np.sin(la * 3.0))


def build_ecmwf_file(step: int, drop: set[str] | None = None, tp_units_bad: bool = False, tp_scale=1.0) -> tuple[bytes, str]:
    import json

    drop = drop or set()
    entries: list[dict] = []
    body = b""

    def add(meta: dict, buf: bytes) -> None:
        nonlocal body
        entries.append({**meta, "_offset": len(body), "_length": len(buf)})
        body += buf

    if "tp" not in drop:
        tp = make_message(param_id=228228 if tp_units_bad else 228, step_type="accum", start=0, end=step, values=grid_field(lambda la, lo: ecmwf_precip_m(step)(la, lo) * tp_scale))
        add({"param": "tp", "levtype": "sfc", "step": str(step), "type": "fc"}, tp)
    add({"param": "sf", "levtype": "sfc", "step": str(step), "type": "fc"}, make_message(param_id=144, step_type="accum", start=0, end=step, values=grid_field(lambda la, lo: ecmwf_precip_m(step)(la, lo) * 0.4)))
    add({"param": "2t", "levtype": "sfc", "step": str(step), "type": "fc"}, make_message(short_name="t", end=step))  # an unrelated field
    for lev in PL_LEVELS:
        add({"param": "t", "levtype": "pl", "levelist": str(lev), "step": str(step), "type": "fc"}, make_message(short_name="t", levtype="pl", level=lev, end=step, values=grid_field(lambda la, lo, lev=lev: la * 0 + gfs_temp_k(lev))))
        add({"param": "gh", "levtype": "pl", "levelist": str(lev), "step": str(step), "type": "fc"}, make_message(short_name="gh", levtype="pl", level=lev, end=step, values=grid_field(lambda la, lo, lev=lev: la * 0 + gfs_height(lev))))
    return body, "\n".join(json.dumps(e) for e in entries) + "\n"


def serve_ecmwf(run: datetime, max_step: int, root: str = "https://example.invalid/ecmwf", avail: datetime | None = None, **kw) -> FakeHttp:
    import ecmwf_open

    http = FakeHttp()
    for s in [x for x in ecmwf_open.STEPS if x <= max_step]:
        body, idx = build_ecmwf_file(s, **kw)
        http.files[ecmwf_open.data_url(root, run, s)] = body
        http.files[ecmwf_open.index_url(root, run, s)] = idx.encode()
        if avail:
            http.last_modified[ecmwf_open.index_url(root, run, s)] = avail
    return http
