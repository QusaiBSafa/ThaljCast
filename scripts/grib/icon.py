"""DWD ICON global (icosahedral, ~13 km) from DWD open data (opendata.dwd.de).

LAYOUT (VERIFIED by the probe runs of 2026-12-10, after DWD's feed migration of about 30 November 2026):

  {root} = https://opendata.dwd.de/weather/nwp/v1/m/icon
  surface fields   {root}/p/{PARAM}/r/{YYYY-MM-DDTHH:00}/s/PT{hhh}H00M.grib2          (TOT_PREC, SNOW_GSP, SNOW_CON, CLAT, ...)
  pressure levels  {root}/p/{PARAM}/lvt1/100/lv1/{PA}/r/{YYYY-MM-DDTHH:00}/s/PT{hhh}H00M.grib2   (T, FI; PA in pascal)
  (lvt1/150 are the 120 model levels; not used)

The run folders 00/06/12/18 are all listed; the 00 run had 113 files per surface parameter (hourly to 78 h, 3-hourly to 180 h).
STILL UNVERIFIED (the first real fetch decides): whether the files are bz2 (the name says .grib2, so no), the grid type and
units of the data messages, and where CLAT/CLON live (the run folders of p/CLAT and p/CLON each hold an `s/` folder).
Everything that is not known is checked at run time and fails closed:

  * file names come from the directory listings and are parsed with one regular expression; a run counts as complete only
    when its listings contain every hour and level we need,
  * the cell centres (CLAT/CLON) come from the same server; every data message must have the same number of points and
    grid UUID, or the run fails,
  * units, accumulation from run start, step and level are checked on every decoded message (engine.expect).

Fields: TOT_PREC (accumulated precipitation), SNOW_GSP + SNOW_CON (accumulated snowfall water equivalent, summed), T and FI
on 1000/925/850/700 hPa (freezing level through freezing.ts, as for the other models). If neither snow parameter exists
the model is published for the rain layer only; if only one of them exists the run fails (half a snowfall is wrong).
"""

from __future__ import annotations

import bz2
import logging
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

import numpy as np

from crop import GridError
from decode import Decoded, RawMessage, decode_raw
from engine import DataError, HttpLike, Job, RunData, VarData, check_accumulation, expect, require_finite, run_jobs
from listing import dirs_only, files_only, list_dir
from net import NotFound
from regrid import IconBoxMean, coords_to_degrees

LOG = logging.getLogger("icon")

MODEL = "icon"
DWD_BASE = "https://opendata.dwd.de"
KNOWN_ROOT = f"{DWD_BASE}/weather/nwp/v1/m/icon"
MAX_HOUR = 180
PRESSURE_LEVELS_HPA = [1000, 925, 850, 700]  # same as scripts/ingest/freezing.ts
G = 9.80665  # m s-2, geopotential (m2 s-2) -> geopotential height (m)

# 3-hourly precipitation steps (hourly to 78 h and 3-hourly to 180 h are VERIFIED: 113 files per parameter in the 00 run).
PRECIP_HOURS = list(range(3, MAX_HOUR + 1, 3))
# Chunk end hours (scripts/ingest/build.ts, clipped at 180 h).
PL_HOURS = list(range(3, 169, 3)) + list(range(174, MAX_HOUR + 1, 6))

# Parameter folder names under {root}/p/ (VERIFIED by listing).
P_PRECIP, P_SNOW_GSP, P_SNOW_CON, P_T, P_FI, P_CLAT, P_CLON = "TOT_PREC", "SNOW_GSP", "SNOW_CON", "T", "FI", "CLAT", "CLON"

STEP_RE = re.compile(r"^PT(?P<h>\d{3})H(?P<m>\d{2})M\.grib2(?P<bz>\.bz2)?$")
GRID_FILE_RE = re.compile(r"\.grib2(\.bz2)?$")

PRECIP_UNITS = {"kg m**-2", "kg m-2", "mm"}
SNOW_UNITS = PRECIP_UNITS
T_UNITS = {"K"}
FI_UNITS = {"m**2 s**-2", "m2 s-2", "m^2 s^-2", "m2/s2"}  # geopotential: divided by g
GH_UNITS = {"gpm", "m"}  # already a height
# See gem.py: ECMWF's lossy packing gave a 0.06 mm decrease in its first run; nothing is known yet about ICON's.
ACC_TOLERANCE_MM = 0.25
SNOW_EXCESS_TOLERANCE_MM = 0.5
MAX_COMPRESSED_BYTES = 96 * 1024 * 1024
MAX_RAW_BYTES = 256 * 1024 * 1024  # 2.95 M cells * 8 bytes = 24 MB per field; far more than that is not an ICON field


@dataclass(frozen=True)
class IconFile:
    name: str
    url: str
    label: str  # "TOT_PREC", "T 85000 Pa", ... for the log
    hour: int | None
    compressed: bool


def parse_step(name: str) -> tuple[int, bool] | None:
    """`PT024H00M.grib2` -> (24, False). Anything else (other minutes, other extension) is not a step file."""
    m = STEP_RE.match(name)
    if not m or int(m["m"]) != 0:
        return None
    return int(m["h"]), bool(m["bz"])


def run_key(run: datetime) -> str:
    return run.strftime("%Y%m%d%H")


def run_folder(run: datetime) -> str:
    return run.strftime("%Y-%m-%dT%H:00")


def candidate_runs(now: datetime, count: int = 4) -> list[datetime]:
    """Newest 00/12 UTC cycles at or before `now`. DWD keeps about four runs, so a few candidates are enough."""
    now = now.astimezone(timezone.utc)
    cycle = now.replace(minute=0, second=0, microsecond=0, hour=12 if now.hour >= 12 else 0)
    return [cycle - timedelta(hours=12 * i) for i in range(count)]


# --------------------------------------------------------------------------- bz2


def bunzip(buf: bytes, max_out: int = MAX_RAW_BYTES) -> bytes:
    """bz2 stream -> bytes. A stream that ends early (truncated download) or inflates past `max_out` is an error."""
    d = bz2.BZ2Decompressor()
    try:
        out = d.decompress(buf, max_length=max_out + 1)
    except (OSError, ValueError, EOFError) as err:
        raise DataError(f"bz2 stream is damaged: {err}") from err
    if len(out) > max_out:
        raise DataError(f"bz2 stream inflates to more than {max_out} bytes; refusing to continue")
    if not d.eof:
        raise DataError(f"bz2 stream is truncated ({len(buf)} compressed bytes read, {len(out)} bytes out, no end marker)")
    if d.unused_data:
        raise DataError(f"{len(d.unused_data)} bytes follow the end of the bz2 stream")
    return out


# --------------------------------------------------------------------------- discovery


def discover_root(http: HttpLike, base: str = DWD_BASE, known: str | None = None) -> tuple[str, list[str]]:
    """The directory that holds `p/` (parameter folders). Checks the known path; raises DataError with what it saw."""
    known = known or f"{base}/weather/nwp/v1/m/icon"
    trail: list[str] = []
    try:
        names = list_dir(http, f"{known}/p")
    except NotFound:
        trail.append(f"{known}/p/ -> not found")
    else:
        trail.append(f"{known}/p/ -> {len(names)} entries: {', '.join(names[:12])}")
        if P_PRECIP + "/" in names:
            return known, trail
    raise DataError("ICON: no parameter folders (p/TOT_PREC/) found; looked at:\n  " + "\n  ".join(trail))


def _step_files(http: HttpLike, dir_url: str, label: str) -> dict[int, IconFile]:
    """hour -> file for one `.../s/` folder. A missing folder is an empty result (the run is not there)."""
    try:
        names = list_dir(http, dir_url)
    except NotFound:
        return {}
    out: dict[int, IconFile] = {}
    for n in files_only(names):
        p = parse_step(n)
        if p:
            out[p[0]] = IconFile(n, f"{dir_url}/{n}", label, p[0], p[1])
    return out


def surface_dir(root: str, param: str, run: datetime) -> str:
    return f"{root}/p/{param}/r/{run_folder(run)}/s"


def level_dir(root: str, param: str, level_hpa: int, run: datetime) -> str:
    return f"{root}/p/{param}/lvt1/100/lv1/{level_hpa * 100}/r/{run_folder(run)}/s"


@dataclass
class IconRun:
    run: datetime
    root: str
    available_at: datetime
    precip: dict[int, IconFile]
    snow_gsp: dict[int, IconFile] | None
    snow_con: dict[int, IconFile] | None
    t: dict[int, dict[int, IconFile]]  # level -> hour -> file
    fi: dict[int, dict[int, IconFile]]
    clat: IconFile
    clon: IconFile
    notes: list[str] = field(default_factory=list)

    @property
    def layers(self) -> list[str]:
        return ["snow", "rain"] if self.snow_gsp is not None else ["rain"]


def _missing(have: dict[int, IconFile], need: list[int]) -> list[int]:
    return [h for h in need if h not in have]


def _grid_file(http: HttpLike, root: str, param: str, prefer: datetime) -> IconFile:
    """CLAT/CLON: the file in the `s/` folder of the preferred run, else of the newest run that has one."""
    try:
        runs = sorted((n for n in dirs_only(list_dir(http, f"{root}/p/{param}/r"))), reverse=True)
    except NotFound:
        runs = []
    order = [run_folder(prefer)] + [r for r in runs if r != run_folder(prefer)]
    for r in order:
        d = f"{root}/p/{param}/r/{r}/s"
        try:
            names = [n for n in files_only(list_dir(http, d)) if GRID_FILE_RE.search(n)]
        except NotFound:
            continue
        if names:
            names.sort(key=lambda n: (parse_step(n) is None or parse_step(n)[0] != 0, n))  # the hour-0 file first
            return IconFile(names[0], f"{d}/{names[0]}", param, 0, names[0].endswith(".bz2"))
    raise DataError(f"ICON: no {param} grid file found under {root}/p/{param}/r/*/s/; the native grid can not be interpolated without it")


def resolve_run(http: HttpLike, root: str, run: datetime) -> IconRun | None:
    """The run's files from the listings, or None if the run is not (completely) there. Raises DataError for a layout we
    can not work with (a needed parameter or level folder is absent, or only half of the snowfall)."""
    key = run_key(run)
    try:
        params = dirs_only(list_dir(http, f"{root}/p"))
    except NotFound:
        raise DataError(f"ICON: {root}/p/ not found; DWD's layout has changed again") from None
    for p in (P_PRECIP, P_T, P_FI, P_CLAT, P_CLON):
        if p not in params:
            raise DataError(f"ICON: parameter folder {p!r} is not in {root}/p/ ({len(params)} folders)")
    precip = _step_files(http, surface_dir(root, P_PRECIP, run), "TOT_PREC")
    if not precip:
        LOG.info("icon %s: no TOT_PREC files in %s", key, surface_dir(root, P_PRECIP, run))
        return None
    if _missing(precip, PRECIP_HOURS):
        LOG.info("icon %s: TOT_PREC incomplete, missing hours %s", key, _missing(precip, PRECIP_HOURS)[:6])
        return None

    have_gsp, have_con = P_SNOW_GSP in params, P_SNOW_CON in params
    notes: list[str] = []
    gsp = con = None
    if have_gsp != have_con:
        raise DataError(f"ICON: only one of {P_SNOW_GSP} / {P_SNOW_CON} exists in {root}/p/; half a snowfall total would be wrong")
    if have_gsp:
        gsp = _step_files(http, surface_dir(root, P_SNOW_GSP, run), P_SNOW_GSP)
        con = _step_files(http, surface_dir(root, P_SNOW_CON, run), P_SNOW_CON)
        for nm, got in ((P_SNOW_GSP, gsp), (P_SNOW_CON, con)):
            if _missing(got, PRECIP_HOURS):
                LOG.info("icon %s: %s incomplete, missing hours %s", key, nm, _missing(got, PRECIP_HOURS)[:6])
                return None
    else:
        notes.append(f"neither {P_SNOW_GSP} nor {P_SNOW_CON} exists in {root}/p/; ICON will be published for the rain layer only")

    t, fi = {}, {}
    for param, store in ((P_T, t), (P_FI, fi)):
        try:
            levels = dirs_only(list_dir(http, f"{root}/p/{param}/lvt1/100/lv1"))
        except NotFound:
            raise DataError(f"ICON: no isobaric levels folder {root}/p/{param}/lvt1/100/lv1/") from None
        for lev in PRESSURE_LEVELS_HPA:
            if str(lev * 100) not in levels:
                raise DataError(f"ICON: {param} has no {lev * 100} Pa level in {root}/p/{param}/lvt1/100/lv1/ (has: {', '.join(levels[:20])})")
            store[lev] = _step_files(http, level_dir(root, param, lev, run), f"{param} {lev * 100} Pa")
            miss = _missing(store[lev], PL_HOURS)
            if miss:
                LOG.info("icon %s: %s at %d hPa incomplete, missing hours %s", key, param, lev, miss[:6])
                return None

    clat = _grid_file(http, root, P_CLAT, run)
    clon = _grid_file(http, root, P_CLON, run)

    head = http.head(precip[MAX_HOUR].url)
    if not head.exists:
        LOG.info("icon %s: the %d h TOT_PREC file is listed but HEAD says HTTP %s", key, MAX_HOUR, head.status)
        return None
    lm = head.last_modified
    if lm is None:
        LOG.warning("icon %s: no Last-Modified on the %d h TOT_PREC file; using the current time as availableAt", key, MAX_HOUR)
    return IconRun(run, root, lm or datetime.now(timezone.utc), precip, gsp, con, t, fi, clat, clon, notes)


def find_complete_run(http: HttpLike, now: datetime, only: datetime | None = None, root: str | None = None) -> IconRun | None:
    """Newest complete run (see resolve_run)."""
    if root is None:
        root, trail = discover_root(http)
        for line in trail:
            LOG.info("icon root: %s", line)
    for run in [only] if only else candidate_runs(now):
        got = resolve_run(http, root, run)
        if got:
            return got
    return None


# --------------------------------------------------------------------------- the native grid


def fetch_message(http: HttpLike, url: str, compressed: bool) -> bytes:
    buf = http.get_file(url, MAX_COMPRESSED_BYTES)
    return bunzip(buf) if compressed else buf


def load_grid(http: HttpLike, found: IconRun) -> IconBoxMean:
    """Download CLAT and CLON, check them and build the box-mean regridder."""
    raws: dict[str, RawMessage] = {}
    for d, f in ((P_CLAT, found.clat), (P_CLON, found.clon)):
        raws[d] = decode_raw(fetch_message(http, f.url, f.compressed))
        k = raws[d].keys
        LOG.info("icon grid %s: %s gridType=%s numberOfDataPoints=%s uuidOfHGrid=%s units=%r %d values", d, f.name, k.get("gridType"), k.get("numberOfDataPoints"), k.get("uuidOfHGrid"), k.get("units"), raws[d].values.size)
        if k.get("gridType") != "unstructured_grid":
            raise GridError(f"{f.name}: gridType {k.get('gridType')!r}, expected unstructured_grid")
    clat, clon = raws[P_CLAT], raws[P_CLON]
    if clat.values.size != clon.values.size:
        raise GridError(f"CLAT has {clat.values.size} values, CLON {clon.values.size}")
    if clat.keys.get("uuidOfHGrid") != clon.keys.get("uuidOfHGrid"):
        raise GridError(f"CLAT and CLON name different grids ({clat.keys.get('uuidOfHGrid')} vs {clon.keys.get('uuidOfHGrid')})")
    lat = coords_to_degrees(clat.values, clat.keys.get("units"), "CLAT")
    lon = coords_to_degrees(clon.values, clon.keys.get("units"), "CLON")
    uuid = clat.keys.get("uuidOfHGrid")
    uuid = uuid.hex() if isinstance(uuid, (bytes, bytearray)) else (str(uuid) if uuid is not None else None)
    box = IconBoxMean.build(lat, lon, uuid)
    n = box.ncells
    keys = clat.keys
    if keys.get("numberOfDataPoints") is not None and int(keys["numberOfDataPoints"]) != n:
        raise GridError(f"CLAT says {keys['numberOfDataPoints']} data points but holds {n} values")
    LOG.info("icon grid: %d cells, %d inside the domain boxes (%d..%d per 0.25 degree box, %d boxes filled from the nearest cell)", n, box.cells.size, int(box.counts.min()), int(box.counts.max()), box.nearest_fallbacks)
    return box


def make_decoder(box: IconBoxMean):
    def decode_icon(buf: bytes) -> Decoded:
        raw = decode_raw(buf)
        if raw.keys.get("gridType") != "unstructured_grid":
            raise GridError(f"gridType {raw.keys.get('gridType')!r}, expected unstructured_grid (ICON's native grid)")
        box.check_message(raw.keys)
        out = box.apply(raw.values)
        desc = f"unstructured {box.ncells} cells uuid={raw.keys.get('uuidOfHGrid')} box-mean"
        return Decoded(values=out, keys=raw.keys, grid=None, nbytes=raw.nbytes, nan_count=int(np.isnan(out).sum()), grid_desc=desc)

    return decode_icon


# --------------------------------------------------------------------------- jobs and assembly


def plan_jobs(found: IconRun, decoder) -> list[Job]:
    jobs: list[Job] = []

    def add(key, f: IconFile, check):
        jobs.append(Job(key, f.url, 0, None, check, f"{f.label}/{f.name}", fetch=lambda http, f=f: fetch_message(http, f.url, f.compressed), decode=decoder))

    for h in PRECIP_HOURS:
        add(("precip", h), found.precip[h], expect(units=PRECIP_UNITS, step_type="accum", start_h=0, end_h=h))
        if found.snow_gsp is not None and found.snow_con is not None:
            add(("snow_gsp", h), found.snow_gsp[h], expect(units=SNOW_UNITS, step_type="accum", start_h=0, end_h=h))
            add(("snow_con", h), found.snow_con[h], expect(units=SNOW_UNITS, step_type="accum", start_h=0, end_h=h))
    for h in PL_HOURS:
        for lev in PRESSURE_LEVELS_HPA:
            add((f"t{lev}", h), found.t[lev][h], expect(units=T_UNITS, step_type="instant", end_h=h, type_of_level="isobaricInhPa", level=lev))
            add((f"fi{lev}", h), found.fi[lev][h], expect(units=FI_UNITS | GH_UNITS, step_type="instant", end_h=h, type_of_level="isobaricInhPa", level=lev))
    return jobs


def assemble(results: dict[tuple, Decoded], have_snow: bool) -> tuple[dict[str, VarData], dict]:
    def stack(kind: str, hours: list[int]) -> np.ndarray:
        missing = [h for h in hours if (kind, h) not in results]
        if missing:
            raise DataError(f"missing decoded {kind} for hours {missing[:5]}")
        return np.stack([results[(kind, h)].values for h in hours])

    precip = check_accumulation("precip_acc", PRECIP_HOURS, stack("precip", PRECIP_HOURS), ACC_TOLERANCE_MM)
    require_finite("precip_acc", precip)
    out: dict[str, VarData] = {"precip_acc": VarData("mm", PRECIP_HOURS, precip)}
    notes: dict = {"grid_method": "mean of ICON cell centres in 0.25 degree boxes", "snow": "SNOW_GSP + SNOW_CON" if have_snow else "none: no snowfall parameters; rain layer only"}
    if have_snow:
        gsp = check_accumulation("snow_gsp", PRECIP_HOURS, stack("snow_gsp", PRECIP_HOURS), ACC_TOLERANCE_MM)
        con = check_accumulation("snow_con", PRECIP_HOURS, stack("snow_con", PRECIP_HOURS), ACC_TOLERANCE_MM)
        snow = (gsp + con).astype(np.float32)
        require_finite("snow_acc", snow)
        excess = float(np.nanmax(snow - precip))
        notes["snow_minus_precip_max_mm"] = round(excess, 3)
        if excess > SNOW_EXCESS_TOLERANCE_MM:
            raise DataError(f"snow_acc (SNOW_GSP + SNOW_CON) exceeds TOT_PREC by {excess:.2f} mm (> {SNOW_EXCESS_TOLERANCE_MM}): not a water-equivalent snowfall of the same precipitation")
        out["snow_acc"] = VarData("mm", PRECIP_HOURS, snow)
    for lev in PRESSURE_LEVELS_HPA:
        out[f"t{lev}"] = VarData("C", PL_HOURS, (stack(f"t{lev}", PL_HOURS) - np.float32(273.15)).astype(np.float32))
        fi_units = {results[(f"fi{lev}", h)].keys.get("units", "").strip() for h in PL_HOURS}
        if len(fi_units) != 1:
            raise DataError(f"FI at {lev} hPa has mixed units {sorted(fi_units)}")
        fi = stack(f"fi{lev}", PL_HOURS)
        out[f"gh{lev}"] = VarData("m", PL_HOURS, (fi / np.float32(G) if next(iter(fi_units)) in FI_UNITS else fi).astype(np.float32))
    return out, notes


def fetch_run(http: HttpLike, found: IconRun, workers: int) -> RunData:
    """Download, decode, regrid and assemble one ICON run. Raises on anything unexpected."""
    key = run_key(found.run)
    for n in found.notes:
        LOG.warning("icon %s: %s", key, n)
    box = load_grid(http, found)
    jobs = plan_jobs(found, make_decoder(box))
    LOG.info("icon %s: downloading %d files from %s", key, len(jobs), found.root)
    summaries: dict[str, str] = {}

    def first_of_kind(job: Job, dec: Decoded) -> None:
        if job.key[0] not in summaries:
            summaries[job.key[0]] = f"{job.idx_line} -> {dec.summary()}"
            LOG.info("icon %s: first %s: %s", key, job.key[0], summaries[job.key[0]])

    results = run_jobs(http, jobs, workers, first_of_kind)
    variables, notes = assemble(results, found.snow_gsp is not None)
    notes["root"] = found.root
    notes["grid"] = {"cells": box.ncells, "uuid": box.uuid, "cells_used": int(box.cells.size), "min_per_box": int(box.counts.min()), "max_per_box": int(box.counts.max()), "boxes_from_nearest_cell": box.nearest_fallbacks}
    notes["grid_files"] = [found.clat.url.removeprefix(found.root + "/"), found.clon.url.removeprefix(found.root + "/")]
    log = [j.idx_line for j in jobs]
    return RunData(MODEL, found.run, found.available_at, found.root, variables, log=log, decoded=summaries, notes=notes, layers=found.layers)

