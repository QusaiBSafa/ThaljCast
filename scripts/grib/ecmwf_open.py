"""ECMWF open data, IFS oper (control/HRES) 0.25 degree, from the AWS mirror (fallback: the ECMWF portal).

Named ecmwf_open.py, not ecmwf.py: a module called `ecmwf` in this folder would shadow the `ecmwf` namespace
package of ecmwf-opendata. That package is used only for its table of source URLs (ecmwf.opendata.urls.URLS:
"aws", "ecmwf", ...), so no hand-typed bucket name is needed. File names follow the documented pattern
`[ROOT]/[yyyymmdd]/[HH]z/ifs/0p25/oper/[yyyymmdd][HH]0000-[step]h-oper-fc.grib2` (VERIFIED, plan 2.2) with the
`.index` next to each file (one JSON object per message, `_offset`/`_length`).

Native steps: 3..144 by 3, then 150..360 by 6 (00/12 UTC runs; VERIFIED). Fields: tp and sf (accumulated from the
start of the run, metres of water: units and accumulation are checked on every decoded message), t and gh on
1000/925/850/700 hPa.
"""

from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import numpy as np

from decode import Decoded
from engine import DataError, HttpLike, Job, RunData, VarData, check_accumulation, expect, require_finite, run_jobs
from idx import EcmwfEntry, ecmwf_find, parse_ecmwf_index
from errors import PipelineError
from net import FetchError

LOG = logging.getLogger("ecmwf")

MODEL, RESOL, STREAM, TYPE = "ifs", "0p25", "oper", "fc"
STEPS = list(range(3, 145, 3)) + list(range(150, 361, 6))
PRESSURE_LEVELS_HPA = [1000, 925, 850, 700]  # same as scripts/ingest/freezing.ts

# ecCodes `units` as expected for these parameters (ASSUMED; mismatches are errors and the probe prints the real ones).
TP_UNITS = {"m"}
# tp and sf are lossy-packed (CCSDS); the first real run showed a 0.061 mm decrease between two steps of one cell, which is
# packing noise. Decreases up to this size (mm) are clamped to 0, larger ones fail the run. (GFS keeps the stricter default.)
ACC_TOLERANCE_MM = 0.25
SF_UNITS = {"m of water equivalent", "m"}
T_UNITS = {"K"}
GH_UNITS = {"gpm", "m"}


def default_roots() -> list[tuple[str, str]]:
    """[(name, url)] in order of preference: AWS mirror first, the ECMWF portal as fallback."""
    from ecmwf.opendata.urls import URLS  # the installed client's table; not copied here on purpose

    return [(n, URLS[n]) for n in ("aws", "ecmwf") if n in URLS]


def run_key(run: datetime) -> str:
    return run.strftime("%Y%m%d%H")


def file_stem(root: str, run: datetime, step: int) -> str:
    ymd, hh = run.strftime("%Y%m%d"), run.strftime("%H")
    return f"{root}/{ymd}/{hh}z/{MODEL}/{RESOL}/{STREAM}/{ymd}{hh}0000-{step}h-{STREAM}-{TYPE}"


def data_url(root: str, run: datetime, step: int) -> str:
    return file_stem(root, run, step) + ".grib2"


def index_url(root: str, run: datetime, step: int) -> str:
    return file_stem(root, run, step) + ".index"


def candidate_runs(now: datetime, count: int = 6) -> list[datetime]:
    now = now.astimezone(timezone.utc)
    cycle = now.replace(minute=0, second=0, microsecond=0, hour=12 if now.hour >= 12 else 0)
    return [cycle - timedelta(hours=12 * i) for i in range(count)]


def last_step(max_step: int = 360) -> int:
    return max(s for s in STEPS if s <= max_step)


def find_complete_run(http: HttpLike, roots: list[tuple[str, str]], now: datetime, only: datetime | None = None, max_step: int = 360):
    """(run, root_name, root_url, available_at) of the newest run whose last step's .index exists on some root."""
    for run in [only] if only else candidate_runs(now):
        for name, root in roots:
            url = index_url(root, run, last_step(max_step))
            try:
                head = http.head(url)
            except FetchError as err:
                LOG.warning("ecmwf %s: %s on %s: %s", run_key(run), "HEAD failed", name, err)
                continue
            if head.exists:
                lm = head.last_modified
                if lm is None:
                    LOG.warning("ecmwf %s: no Last-Modified on %s; using the current time as availableAt", run_key(run), url)
                return run, name, root, (lm or now)
            LOG.info("ecmwf %s: %s -> HTTP %s (not on %s yet)", run_key(run), url, head.status, name)
    return None


def roots_with_run(http: HttpLike, roots: list[tuple[str, str]], run: datetime, now: datetime, max_step: int = 360) -> list[tuple[str, str, datetime]]:
    """[(name, root_url, available_at)] for every root that has the run's last-step .index, in order of preference."""
    out = []
    for name, root in roots:
        try:
            head = http.head(index_url(root, run, last_step(max_step)))
        except FetchError as err:
            LOG.warning("ecmwf %s: HEAD failed on %s: %s", run_key(run), name, err)
            continue
        if head.exists:
            out.append((name, root, head.last_modified or now))
    return out


def is_fetch_failure(err: BaseException) -> bool:
    """True for a network/server failure (also when wrapped in a DataError); false for bad content (units, fields)."""
    return isinstance(err, FetchError) or isinstance(err.__cause__, FetchError)


def _fetch_indexes(http: HttpLike, root: str, run: datetime, steps: list[int], workers: int) -> dict[int, list[EcmwfEntry]]:
    def one(step: int) -> tuple[int, list[EcmwfEntry]]:
        url = index_url(root, run, step)
        try:
            return step, parse_ecmwf_index(http.get_text(url))
        except PipelineError as err:
            raise DataError(f"{url}: {err}") from err

    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        return dict(pool.map(one, steps))


def plan_jobs(root: str, run: datetime, indexes: dict[int, list[EcmwfEntry]], max_step: int = 360) -> list[Job]:
    jobs: list[Job] = []
    for step in [s for s in STEPS if s <= max_step]:
        entries, url = indexes[step], data_url(root, run, step)
        tp = ecmwf_find(entries, "tp", "sfc", step)
        sf = ecmwf_find(entries, "sf", "sfc", step)
        jobs.append(Job(("tp", step), url, tp.offset, tp.length,
                        expect(units=TP_UNITS, step_type="accum", start_h=0, end_h=step, type_of_level="surface", short_name="tp"), tp.raw))
        jobs.append(Job(("sf", step), url, sf.offset, sf.length,
                        expect(units=SF_UNITS, step_type="accum", start_h=0, end_h=step, type_of_level="surface", short_name="sf"), sf.raw))
        for lev in PRESSURE_LEVELS_HPA:
            t = ecmwf_find(entries, "t", "pl", step, lev)
            z = ecmwf_find(entries, "gh", "pl", step, lev)
            jobs.append(Job((f"t{lev}", step), url, t.offset, t.length,
                            expect(units=T_UNITS, step_type="instant", end_h=step, type_of_level="isobaricInhPa", level=lev, short_name="t"), t.raw))
            jobs.append(Job((f"gh{lev}", step), url, z.offset, z.length,
                            expect(units=GH_UNITS, step_type="instant", end_h=step, type_of_level="isobaricInhPa", level=lev, short_name="gh"), z.raw))
    return jobs


def assemble(results: dict[tuple, Decoded], max_step: int = 360) -> dict[str, VarData]:
    steps = [s for s in STEPS if s <= max_step]

    def stack(kind: str) -> np.ndarray:
        missing = [s for s in steps if (kind, s) not in results]
        if missing:
            raise DataError(f"missing decoded {kind} for steps {missing[:5]}")
        return np.stack([results[(kind, s)].values for s in steps])

    tp_mm = check_accumulation("precip_acc", steps, stack("tp") * np.float32(1000.0), ACC_TOLERANCE_MM)
    sf_mm = check_accumulation("snow_acc", steps, stack("sf") * np.float32(1000.0), ACC_TOLERANCE_MM)
    require_finite("precip_acc", tp_mm)
    out: dict[str, VarData] = {"precip_acc": VarData("mm", steps, tp_mm), "snow_acc": VarData("mm", steps, sf_mm)}
    for lev in PRESSURE_LEVELS_HPA:
        out[f"t{lev}"] = VarData("C", steps, (stack(f"t{lev}") - np.float32(273.15)).astype(np.float32))
        out[f"gh{lev}"] = VarData("m", steps, stack(f"gh{lev}"))
    return out


def fetch_run(http: HttpLike, root_name: str, root: str, run: datetime, available_at: datetime, workers: int, max_step: int = 360) -> RunData:
    steps = [s for s in STEPS if s <= max_step]
    LOG.info("ecmwf %s: reading %d index files from %s", run_key(run), len(steps), root_name)
    indexes = _fetch_indexes(http, root, run, steps, workers)
    jobs = plan_jobs(root, run, indexes, max_step)
    LOG.info("ecmwf %s: downloading %d messages (%s bytes known)", run_key(run), len(jobs), sum(j.length or 0 for j in jobs))
    summaries: dict[str, str] = {}

    def first_of_kind(job: Job, dec: Decoded) -> None:
        if job.key[0] not in summaries:
            summaries[job.key[0]] = f"{job.idx_line} -> {dec.summary()}"
            LOG.info("ecmwf %s: first %s: %s", run_key(run), job.key[0], summaries[job.key[0]])

    results = run_jobs(http, jobs, workers, first_of_kind)
    variables = assemble(results, max_step)
    log = [f"{j.url.rsplit('/', 1)[-1]} {j.idx_line} len={j.length}" for j in jobs]
    return RunData("ecmwf", run, available_at, f"{root_name}: {root}", variables, log=log, decoded=summaries)
