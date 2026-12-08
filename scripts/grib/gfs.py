"""NOAA GFS 0.25 degree (pgrb2.0p25) from the AWS open-data bucket, fetched with `.idx` byte ranges.

All names below that the plan marks ASSUMED (docs/direct-pipeline-plan.md section 2.1) are matched against the
real `.idx` at run time; a line that is not found is an error that prints the lines that were found. Paths and
names live in this one table so that a GFSv17 move (late 2027, "significant folder directory structure and name
changes") is a one-place edit.
"""

from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import numpy as np

from crop import NX, NY
from decode import Decoded
from engine import DataError, HttpLike, Job, RunData, VarData, check_accumulation, expect, require_finite, run_jobs
from idx import GfsEntry, SelectionError, gfs_instant, gfs_run_total, parse_gfs_idx
from errors import PipelineError

LOG = logging.getLogger("gfs")

BASE_URL = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"
PATH = "gfs.{ymd}/{hh}/atmos/gfs.t{hh}z.pgrb2.0p25.f{fff:03d}"  # VERIFIED (Herbie docs)

PRESSURE_LEVELS_HPA = [1000, 925, 850, 700]  # same as scripts/ingest/freezing.ts
# Forecast hours of the 0.25 degree files: hourly 0-120, 3-hourly after (VERIFIED, plan 2.1).
PRECIP_HOURS = list(range(1, 121)) + list(range(123, 361, 3))
# Hours at which TCF chunks need an instantaneous freezing level: the chunk end hours of scripts/ingest/build.ts.
PL_HOURS = list(range(3, 169, 3)) + list(range(174, 361, 6))

# Names as they appear in the .idx (VAR:LEVEL). APCP/CPOFP/CSNOW strings VERIFIED from the 0.50 degree inventory;
# the 0.25 degree file is ASSUMED to match.
APCP = ("APCP", "surface")
CPOFP = ("CPOFP", "surface")
HGT0C = ("HGT", "0C isotherm")

# Units as reported by ecCodes' `units` key (ASSUMED; the probe prints the real ones, a mismatch is an error).
APCP_UNITS = {"kg m**-2", "kg m-2", "mm"}
CPOFP_UNITS = {"%", "percent", "Percent"}
TMP_UNITS = {"K"}
HGT_UNITS = {"gpm", "m"}


def run_key(run: datetime) -> str:
    return run.strftime("%Y%m%d%H")


def file_url(run: datetime, hour: int, base: str = BASE_URL) -> str:
    return f"{base}/" + PATH.format(ymd=run.strftime("%Y%m%d"), hh=run.strftime("%H"), fff=hour)


def candidate_runs(now: datetime, count: int = 6) -> list[datetime]:
    """Newest 00/12 UTC cycles at or before `now`, newest first."""
    now = now.astimezone(timezone.utc)
    cycle = now.replace(minute=0, second=0, microsecond=0, hour=12 if now.hour >= 12 else 0)
    return [cycle - timedelta(hours=12 * i) for i in range(count)]


def last_hour(max_hour: int = 360) -> int:
    return max(h for h in PRECIP_HOURS if h <= max_hour)


def find_complete_run(http: HttpLike, now: datetime, only: datetime | None = None, base: str = BASE_URL, max_hour: int = 360):
    """(run, available_at) of the newest run whose last needed file's .idx exists; None if there is none.

    `available_at` is that .idx's Last-Modified, or `now` if the server does not send one (logged).
    """
    runs = [only] if only else candidate_runs(now)
    for run in runs:
        url = file_url(run, last_hour(max_hour), base) + ".idx"
        head = http.head(url)
        if head.exists:
            lm = head.last_modified
            if lm is None:
                LOG.warning("gfs %s: no Last-Modified on %s; using the current time as availableAt", run_key(run), url)
            return run, (lm or now)
        LOG.info("gfs %s: %s -> HTTP %s (run not complete)", run_key(run), url, head.status)
    return None


def _fetch_indexes(http: HttpLike, run: datetime, hours: list[int], workers: int, base: str) -> dict[int, list[GfsEntry]]:
    def one(h: int) -> tuple[int, list[GfsEntry]]:
        url = file_url(run, h, base) + ".idx"
        try:
            return h, parse_gfs_idx(http.get_text(url))
        except PipelineError as err:
            raise DataError(f"{url}: {err}") from err

    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        return dict(pool.map(one, hours))


def plan_jobs(
    run: datetime, indexes: dict[int, list[GfsEntry]], max_hour: int = 360, base: str = BASE_URL
) -> tuple[list[Job], list[str]]:
    """Every message to download, selected from the indexes. Returns (jobs, warnings)."""
    jobs: list[Job] = []
    warnings: list[str] = []
    for h in [x for x in PRECIP_HOURS if x <= max_hour]:
        entries, url = indexes[h], file_url(run, h, base)
        for i, e in enumerate(gfs_run_total(entries, *APCP, h)):
            jobs.append(Job(("apcp", h, i), url, e.offset, e.length,
                            expect(units=APCP_UNITS, step_type="accum", start_h=0, end_h=h, type_of_level="surface"), e.raw))
        e = gfs_instant(entries, *CPOFP, h)
        jobs.append(Job(("cpofp", h), url, e.offset, e.length,
                        expect(units=CPOFP_UNITS, step_type="instant", end_h=h, type_of_level="surface"), e.raw))
    for h in [x for x in PL_HOURS if x <= max_hour]:
        entries, url = indexes[h], file_url(run, h, base)
        for lev in PRESSURE_LEVELS_HPA:
            t = gfs_instant(entries, "TMP", f"{lev} mb", h)
            z = gfs_instant(entries, "HGT", f"{lev} mb", h)
            jobs.append(Job((f"t{lev}", h), url, t.offset, t.length,
                            expect(units=TMP_UNITS, step_type="instant", end_h=h, type_of_level="isobaricInhPa", level=lev), t.raw))
            jobs.append(Job((f"gh{lev}", h), url, z.offset, z.length,
                            expect(units=HGT_UNITS, step_type="instant", end_h=h, type_of_level="isobaricInhPa", level=lev), z.raw))
        try:  # logged beside our own freezing level for comparison only; its absence is not an error
            z0 = gfs_instant(entries, *HGT0C, h)
            jobs.append(Job(("hgt0c", h), url, z0.offset, z0.length, expect(units=HGT_UNITS, step_type="instant", end_h=h), z0.raw))
        except SelectionError as err:
            warnings.append(f"f{h:03d}: HGT:0C isotherm not found ({err})")
    return jobs, warnings


def assemble(results: dict[tuple, Decoded], max_hour: int = 360) -> tuple[dict[str, VarData], dict]:
    """Decoded messages -> output variables. precip_acc (mm), snow_acc (mm water equivalent), t*/gh*, hgt0c."""
    p_hours = [h for h in PRECIP_HOURS if h <= max_hour]
    pl_hours = [h for h in PL_HOURS if h <= max_hour]
    notes: dict = {"cpofp_raw_min": None, "cpofp_raw_max": None, "precip_with_missing_cpofp_cells": 0}

    def need(key: tuple) -> Decoded:
        if key not in results:
            raise DataError(f"missing decoded field {key}")
        return results[key]

    acc = np.empty((len(p_hours), NY, NX), dtype=np.float64)
    frac = np.empty((len(p_hours), NY, NX), dtype=np.float64)
    for i, h in enumerate(p_hours):
        copies = [results[k] for k in sorted(k for k in results if k[0] == "apcp" and k[1] == h)]
        if not copies:
            raise DataError(f"missing APCP for f{h:03d}")
        for other in copies[1:]:
            if not np.allclose(copies[0].values, other.values, rtol=0, atol=1e-4, equal_nan=True):
                raise DataError(f"f{h:03d}: the {len(copies)} APCP '0-{h}' records disagree; cannot tell which is the run total")
        acc[i] = copies[0].values
        frac[i] = need(("cpofp", h)).values

    precip = check_accumulation("precip_acc", p_hours, acc.astype(np.float32))
    require_finite("precip_acc", precip)

    raw = frac[np.isfinite(frac)]
    if raw.size:
        notes["cpofp_raw_min"], notes["cpofp_raw_max"] = float(raw.min()), float(raw.max())
    fraction = np.clip(frac, 0.0, 100.0) / 100.0  # sentinel values (e.g. negative where there is no precipitation) become 0

    snow = np.zeros_like(precip, dtype=np.float64)
    prev_p = np.zeros((NY, NX))
    prev_s = np.zeros((NY, NX))
    missing_frac = 0
    for i in range(len(p_hours)):
        inc = precip[i].astype(np.float64) - prev_p
        f = fraction[i]
        wet_unknown = (inc > 1e-6) & ~np.isfinite(f)
        missing_frac += int(wet_unknown.sum())
        # Precipitation with an unknown frozen fraction stays NaN so that the TS validation sees the gap;
        # no precipitation means no snow whatever the fraction says.
        s_inc = np.where(inc > 1e-6, inc * f, 0.0)
        cur = prev_s + s_inc
        snow[i] = cur
        prev_p = np.where(np.isfinite(precip[i]), precip[i], prev_p)
        prev_s = np.where(np.isfinite(cur), cur, prev_s)
    notes["precip_with_missing_cpofp_cells"] = missing_frac

    out: dict[str, VarData] = {
        "precip_acc": VarData("mm", p_hours, precip),
        "snow_acc": VarData("mm", p_hours, snow.astype(np.float32)),
    }
    for lev in PRESSURE_LEVELS_HPA:
        out[f"t{lev}"] = VarData("C", pl_hours, np.stack([need((f"t{lev}", h)).values - np.float32(273.15) for h in pl_hours]).astype(np.float32))
        out[f"gh{lev}"] = VarData("m", pl_hours, np.stack([need((f"gh{lev}", h)).values for h in pl_hours]))
    z0_hours = [h for h in pl_hours if ("hgt0c", h) in results]
    if z0_hours:
        out["hgt0c"] = VarData("m", z0_hours, np.stack([results[("hgt0c", h)].values for h in z0_hours]))
    return out, notes


def fetch_run(http: HttpLike, run: datetime, available_at: datetime, workers: int, max_hour: int = 360, base: str = BASE_URL) -> RunData:
    """Download, decode and assemble one GFS run. Raises on anything unexpected."""
    p_hours = [h for h in PRECIP_HOURS if h <= max_hour]
    LOG.info("gfs %s: reading %d index files", run_key(run), len(p_hours))
    indexes = _fetch_indexes(http, run, p_hours, workers, base)
    jobs, warnings = plan_jobs(run, indexes, max_hour, base)
    for w in warnings[:5]:
        LOG.warning("gfs %s: %s", run_key(run), w)
    if len(warnings) > 5:
        LOG.warning("gfs %s: ... and %d more warnings", run_key(run), len(warnings) - 5)
    LOG.info("gfs %s: downloading %d messages (%s bytes known)", run_key(run), len(jobs), sum(j.length or 0 for j in jobs))

    summaries: dict[str, str] = {}

    def first_of_kind(job: Job, dec: Decoded) -> None:
        kind = job.key[0]
        if kind not in summaries:
            summaries[kind] = f"{job.idx_line} -> {dec.summary()}"
            LOG.info("gfs %s: first %s: %s", run_key(run), kind, summaries[kind])

    results = run_jobs(http, jobs, workers, first_of_kind)
    variables, notes = assemble(results, max_hour)
    notes["idx_warnings"] = warnings
    log = [f"{j.url.rsplit('/', 1)[-1]} {j.idx_line} len={j.length}" for j in jobs]
    return RunData("gfs", run, available_at, base, variables, log=log, decoded=summaries, notes=notes)
