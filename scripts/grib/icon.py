"""DWD ICON global (icosahedral, ~13 km) from DWD open data (opendata.dwd.de).

STATUS: written against documentation only. The sandbox that wrote this could not reach opendata.dwd.de, and DWD changed
its feeds around 30 November 2026 ("feed migration", read only second-hand), so no byte of ICON data has been read and the
current layout is unknown. docs/direct-pipeline-stage2-icon-gem.md section 3 lists what is VERIFIED (2nd hand) and what
is ASSUMED. This module therefore works from what the servers list:

  * the root is looked up (known path first, then a look at `weather/nwp/`), and every listing it reads is logged,
  * file names are taken from the directory listings of `{root}/{HH}/{param}/` and parsed with one regular expression;
    nothing is built from a name pattern, so a renamed file is found or reported, not guessed,
  * a run counts as complete only when its listings contain every hour and level we need,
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
# The old path (weather/nwp/icon/grib) is gone: the second real probe (2026-12-10) found weather/nwp/{snow4,v1} and, under
# v1/m/, the model folders aicon, icon, icon-eu, icon-d2, icon-eps, ... The layout below v1/m/icon is NOT known yet.
KNOWN_ROOT = f"{DWD_BASE}/weather/nwp/v1/m/icon"
MAX_HOUR = 180
PRESSURE_LEVELS_HPA = [1000, 925, 850, 700]  # same as scripts/ingest/freezing.ts
G = 9.80665  # m s-2, geopotential (m2 s-2) -> geopotential height (m)

# 3-hourly precipitation steps (hourly to 78 h and 3-hourly to 180 h are VERIFIED 2nd hand: every multiple of 3 exists).
PRECIP_HOURS = list(range(3, MAX_HOUR + 1, 3))
# Chunk end hours (scripts/ingest/build.ts, clipped at 180 h).
PL_HOURS = list(range(3, 169, 3)) + list(range(174, MAX_HOUR + 1, 6))

# Parameter directory names under {root}/{HH}/ (lower case; ASSUMED from the pre-migration layout, checked against the
# listing of {root}/{HH}/ on every run).
DIR_PRECIP, DIR_SNOW_GSP, DIR_SNOW_CON, DIR_T, DIR_FI, DIR_CLAT, DIR_CLON = "tot_prec", "snow_gsp", "snow_con", "t", "fi", "clat", "clon"

FILE_RE = re.compile(
    r"^icon_global_icosahedral_(?P<kind>[a-z-]+)_(?P<run>\d{10})(?:_(?P<fff>\d{3}))?(?:_(?P<lev>\d+))?_(?P<param>[A-Z][A-Z0-9_]*)\.grib2(?P<bz>\.bz2)?$"
)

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
    kind: str
    run: str  # YYYYMMDDHH
    hour: int | None
    level: int | None
    param: str
    compressed: bool


def parse_name(name: str) -> IconFile | None:
    m = FILE_RE.match(name)
    if not m:
        return None
    return IconFile(name, m["kind"], m["run"], int(m["fff"]) if m["fff"] else None, int(m["lev"]) if m["lev"] else None, m["param"], bool(m["bz"]))


def run_key(run: datetime) -> str:
    return run.strftime("%Y%m%d%H")


def candidate_runs(now: datetime, count: int = 4) -> list[datetime]:
    """Newest 00/12 UTC cycles at or before `now`. DWD keeps files for about a day, so a few candidates are enough."""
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


@dataclass
class Layout:
    """What the listings of one run directory say. `files[param_dir]` are the parsed entries of {root}/{HH}/{param_dir}/."""

    root: str
    hh: str
    param_dirs: list[str]
    files: dict[str, list[IconFile]] = field(default_factory=dict)
    trail: list[str] = field(default_factory=list)  # every listing that was read, for the log


def discover_root(http: HttpLike, base: str = DWD_BASE, known: str | None = None) -> tuple[str, list[str]]:
    """The directory that holds the `{HH}/` run directories. Tries the known path, then looks one level up (weather/nwp/)
    for an icon directory. Returns (root, trail); raises DataError with everything it looked at if there is none."""
    known = known or f"{base}/weather/nwp/v1/m/icon"
    trail: list[str] = []

    def has_hours(url: str) -> bool:
        try:
            names = list_dir(http, url)
        except NotFound:
            trail.append(f"{url}/ -> not found")
            return False
        d = dirs_only(names)
        trail.append(f"{url}/ -> {len(names)} entries: {', '.join(names[:12])}")
        return any(re.fullmatch(r"\d{2}", x) for x in d)

    if has_hours(known):
        return known, trail
    nwp = f"{base}/weather/nwp"
    try:
        top = dirs_only(list_dir(http, nwp))
    except NotFound:
        top = []
        trail.append(f"{nwp}/ -> not found")
    else:
        trail.append(f"{nwp}/ -> {', '.join(top)}")
    for d in top:
        if d.lower() == "icon" or d.lower().startswith("icon-global") or d.lower() == "icon_global":
            for sub in ("grib", ""):
                url = f"{nwp}/{d}/{sub}".rstrip("/")
                if url != known and has_hours(url):
                    return url, trail
    raise DataError("ICON: no directory with run folders (00/ 06/ 12/ 18/) found; looked at:\n  " + "\n  ".join(trail))


def read_layout(http: HttpLike, root: str, hh: str, dirs: list[str]) -> Layout:
    names = list_dir(http, f"{root}/{hh}")
    pdirs = dirs_only(names)
    lay = Layout(root, hh, pdirs, trail=[f"{root}/{hh}/ -> {len(pdirs)} parameter directories: {', '.join(pdirs[:40])}"])
    for d in dirs:
        if d not in pdirs:
            continue
        entries = list_dir(http, f"{root}/{hh}/{d}")
        parsed = [p for p in (parse_name(n) for n in files_only(entries)) if p]
        lay.files[d] = parsed
        lay.trail.append(f"{root}/{hh}/{d}/ -> {len(entries)} entries, {len(parsed)} parse as ICON files")
    return lay


def _hours_of(files: list[IconFile], run: str, param: str, kind: str, level: int | None = None) -> dict[int, IconFile]:
    return {f.hour: f for f in files if f.run == run and f.param == param and f.kind == kind and f.level == level and f.hour is not None}


@dataclass
class IconRun:
    run: datetime
    root: str
    available_at: datetime
    layout: Layout
    precip: dict[int, IconFile]
    snow_gsp: dict[int, IconFile] | None
    snow_con: dict[int, IconFile] | None
    t: dict[int, dict[int, IconFile]]  # level -> hour -> file
    fi: dict[int, dict[int, IconFile]]
    clat: IconFile
    clon: IconFile
    grid_dir_hh: str
    notes: list[str] = field(default_factory=list)

    @property
    def layers(self) -> list[str]:
        return ["snow", "rain"] if self.snow_gsp is not None else ["rain"]

    def url(self, d: str, f: IconFile, hh: str | None = None) -> str:
        return f"{self.root}/{hh or self.layout.hh}/{d}/{f.name}"


def _missing(have: dict[int, IconFile], need: list[int]) -> list[int]:
    return [h for h in need if h not in have]


def resolve_run(http: HttpLike, root: str, run: datetime) -> IconRun | None:
    """The run's files from the listings, or None if the run is not (completely) there. Raises DataError for a layout we
    can not work with (a needed parameter directory is absent, or only half of the snowfall)."""
    hh, key = run.strftime("%H"), run_key(run)
    try:
        lay = read_layout(http, root, hh, [DIR_PRECIP, DIR_SNOW_GSP, DIR_SNOW_CON, DIR_T, DIR_FI])
    except NotFound:
        LOG.info("icon %s: %s/%s/ not found", key, root, hh)
        return None
    for d in (DIR_PRECIP, DIR_T, DIR_FI):
        if d not in lay.param_dirs:
            raise DataError(f"ICON: parameter directory {d!r} is not in {root}/{hh}/ (has: {', '.join(lay.param_dirs)})")
    precip = _hours_of(lay.files[DIR_PRECIP], key, "TOT_PREC", "single-level")
    if not precip:
        LOG.info("icon %s: no TOT_PREC single-level files of this run in %s/%s/%s/ (%d files listed)", key, root, hh, DIR_PRECIP, len(lay.files[DIR_PRECIP]))
        return None
    if _missing(precip, PRECIP_HOURS):
        LOG.info("icon %s: TOT_PREC incomplete, missing hours %s", key, _missing(precip, PRECIP_HOURS)[:6])
        return None

    have_gsp, have_con = DIR_SNOW_GSP in lay.param_dirs, DIR_SNOW_CON in lay.param_dirs
    notes: list[str] = []
    gsp = con = None
    if have_gsp != have_con:
        raise DataError(f"ICON: only one of snow_gsp / snow_con exists in {root}/{hh}/ (has: {', '.join(lay.param_dirs)}); half a snowfall total would be wrong")
    if have_gsp:
        gsp = _hours_of(lay.files[DIR_SNOW_GSP], key, "SNOW_GSP", "single-level")
        con = _hours_of(lay.files[DIR_SNOW_CON], key, "SNOW_CON", "single-level")
        for nm, got in (("SNOW_GSP", gsp), ("SNOW_CON", con)):
            if _missing(got, PRECIP_HOURS):
                LOG.info("icon %s: %s incomplete, missing hours %s", key, nm, _missing(got, PRECIP_HOURS)[:6])
                return None
    else:
        notes.append(f"neither snow_gsp nor snow_con exists in {root}/{hh}/ (directories: {', '.join(lay.param_dirs)}); ICON will be published for the rain layer only")

    t, fi = {}, {}
    for lev in PRESSURE_LEVELS_HPA:
        t[lev] = _hours_of(lay.files[DIR_T], key, "T", "pressure-level", lev)
        fi[lev] = _hours_of(lay.files[DIR_FI], key, "FI", "pressure-level", lev)
        for nm, got in (("T", t[lev]), ("FI", fi[lev])):
            miss = _missing(got, PL_HOURS)
            if miss:
                LOG.info("icon %s: %s at %d hPa incomplete, missing hours %s", key, nm, lev, miss[:6])
                return None

    clat, clon, grid_hh = None, None, hh
    for cand in [hh] + [x for x in ("00", "06", "12", "18") if x != hh]:
        try:
            lc = list_dir(http, f"{root}/{cand}/{DIR_CLAT}")
            ln = list_dir(http, f"{root}/{cand}/{DIR_CLON}")
        except NotFound:
            continue
        a = sorted((p for p in (parse_name(n) for n in files_only(lc)) if p and p.param == "CLAT"), key=lambda f: f.run)
        b = sorted((p for p in (parse_name(n) for n in files_only(ln)) if p and p.param == "CLON"), key=lambda f: f.run)
        if a and b:
            clat, clon, grid_hh = a[-1], b[-1], cand
            break
    if clat is None or clon is None:
        raise DataError(f"ICON: no CLAT/CLON grid files found under {root}/{{00,06,12,18}}/{DIR_CLAT}|{DIR_CLON}/; the native grid can not be interpolated without them")

    head = http.head(f"{root}/{hh}/{DIR_PRECIP}/{precip[MAX_HOUR].name}")
    if not head.exists:
        LOG.info("icon %s: the %d h TOT_PREC file is listed but HEAD says HTTP %s", key, MAX_HOUR, head.status)
        return None
    lm = head.last_modified
    if lm is None:
        LOG.warning("icon %s: no Last-Modified on the %d h TOT_PREC file; using the current time as availableAt", key, MAX_HOUR)
    return IconRun(run, root, lm or datetime.now(timezone.utc), lay, precip, gsp, con, t, fi, clat, clon, grid_hh, notes)


def find_complete_run(http: HttpLike, now: datetime, only: datetime | None = None, root: str | None = None) -> IconRun | None:
    """Newest complete run (see resolve_run). Reads the listings of the run directory; DWD publishes no other way to
    learn which files exist (retention is about a day, so there are only a few candidates)."""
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
    for d, f in ((DIR_CLAT, found.clat), (DIR_CLON, found.clon)):
        url = found.url(d, f, found.grid_dir_hh)
        raws[d] = decode_raw(fetch_message(http, url, f.compressed))
        k = raws[d].keys
        LOG.info("icon grid %s: %s gridType=%s numberOfDataPoints=%s uuidOfHGrid=%s units=%r %d values", d, f.name, k.get("gridType"), k.get("numberOfDataPoints"), k.get("uuidOfHGrid"), k.get("units"), raws[d].values.size)
        if k.get("gridType") != "unstructured_grid":
            raise GridError(f"{f.name}: gridType {k.get('gridType')!r}, expected unstructured_grid")
    clat, clon = raws[DIR_CLAT], raws[DIR_CLON]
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

    def add(key, d: str, f: IconFile, hour: int, check):
        url = found.url(d, f)
        jobs.append(Job(key, url, 0, None, check, f.name, fetch=lambda http, url=url, c=f.compressed: fetch_message(http, url, c), decode=decoder))

    for h in PRECIP_HOURS:
        add(("precip", h), DIR_PRECIP, found.precip[h], h, expect(units=PRECIP_UNITS, step_type="accum", start_h=0, end_h=h))
        if found.snow_gsp is not None and found.snow_con is not None:
            add(("snow_gsp", h), DIR_SNOW_GSP, found.snow_gsp[h], h, expect(units=SNOW_UNITS, step_type="accum", start_h=0, end_h=h))
            add(("snow_con", h), DIR_SNOW_CON, found.snow_con[h], h, expect(units=SNOW_UNITS, step_type="accum", start_h=0, end_h=h))
    for h in PL_HOURS:
        for lev in PRESSURE_LEVELS_HPA:
            add((f"t{lev}", h), DIR_T, found.t[lev][h], h, expect(units=T_UNITS, step_type="instant", end_h=h, type_of_level="isobaricInhPa", level=lev))
            add((f"fi{lev}", h), DIR_FI, found.fi[lev][h], h, expect(units=FI_UNITS | GH_UNITS, step_type="instant", end_h=h, type_of_level="isobaricInhPa", level=lev))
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
    notes["grid_files"] = [found.clat.name, found.clon.name]
    log = [j.idx_line for j in jobs]
    return RunData(MODEL, found.run, found.available_at, found.root, variables, log=log, decoded=summaries, notes=notes, layers=found.layers)

