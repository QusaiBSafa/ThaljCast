"""`fetch.py --probe`: look at the real files without publishing anything.

For each model: find the newest complete run, read the index files, print which lines match every field we need
(and that all hours are covered), download ONE message per field type, decode it and print what ecCodes says
(units, step type, grid, value range). Saves sample index files under <out>/probe/ so they can be turned into test
fixtures. Never raises on a missing field: it reports it, and returns False so the job turns red.
"""

from __future__ import annotations

import json
import time
from datetime import datetime
from pathlib import Path

import ecmwf_open
import gfs
from decode import decode
from engine import DataError, HttpLike, expect
from idx import SelectionError, ecmwf_find, gfs_instant, gfs_run_total, parse_ecmwf_index
from errors import PipelineError

GFS_SAMPLE_HOURS = [1, 6, 24, 120, 123, 168, 360]
ECMWF_SAMPLE_STEPS = [3, 24, 144, 150, 360]
GFS_RELATED_VARS = {"APCP", "CPOFP", "CSNOW", "CRAIN", "CFRZR", "CICEP", "PRATE", "SNOD", "WEASD", "ASNOW", "FROZR"}


class Report:
    def __init__(self) -> None:
        self.lines: list[str] = []
        self.ok = True

    def say(self, text: str = "") -> None:
        print(text, flush=True)
        self.lines.append(text)

    def problem(self, text: str) -> None:
        self.ok = False
        self.say(f"PROBLEM: {text}")


def _try_decode(rep: Report, http: HttpLike, label: str, url: str, offset: int, length: int | None, check) -> None:
    t0 = time.time()
    try:
        buf = http.get_range(url, offset, length)
        dec = decode(buf)
        rep.say(f"  decoded {label}: {dec.summary()} [{time.time() - t0:.1f}s, range request OK]")
        check(dec)
    except PipelineError as err:
        rep.problem(f"{label}: {err}")


def probe_gfs(http: HttpLike, now: datetime, only: datetime | None, out: Path, workers: int, base: str = gfs.BASE_URL) -> Report:
    rep = Report()
    rep.say("== GFS 0.25 (pgrb2.0p25) ==")
    found = gfs.find_complete_run(http, now, only, base)
    if not found:
        rep.problem("no complete GFS run found among the last candidates (is the bucket reachable from this runner?)")
        return rep
    run, available = found
    rep.say(f"run {run:%Y-%m-%d %H}Z complete; f360 .idx Last-Modified/availableAt {available:%Y-%m-%d %H:%M}Z ({(available - run).total_seconds() / 3600:.2f} h after cycle time)")
    samples = out / "probe" / "samples"
    samples.mkdir(parents=True, exist_ok=True)

    # 1. coverage over ALL needed hours
    try:
        indexes = gfs._fetch_indexes(http, run, gfs.PRECIP_HOURS, workers, base)
    except DataError as err:
        rep.problem(str(err))
        return rep
    sizes = {h: len(v) for h, v in indexes.items()}
    rep.say(f"index files read: {len(indexes)}; messages per file min/max {min(sizes.values())}/{max(sizes.values())}")
    missing: dict[str, list[int]] = {"APCP run total": [], "CPOFP": [], "PL (TMP/HGT x4)": [], "HGT:0C isotherm": []}
    duplicates = 0
    for h in gfs.PRECIP_HOURS:
        e = indexes[h]
        try:
            duplicates += len(gfs_run_total(e, *gfs.APCP, h)) > 1
        except SelectionError:
            missing["APCP run total"].append(h)
        try:
            gfs_instant(e, *gfs.CPOFP, h)
        except SelectionError:
            missing["CPOFP"].append(h)
        if h in gfs.PL_HOURS:
            try:
                for lev in gfs.PRESSURE_LEVELS_HPA:
                    gfs_instant(e, "TMP", f"{lev} mb", h)
                    gfs_instant(e, "HGT", f"{lev} mb", h)
            except SelectionError:
                missing["PL (TMP/HGT x4)"].append(h)
            try:
                gfs_instant(e, *gfs.HGT0C, h)
            except SelectionError:
                missing["HGT:0C isotherm"].append(h)
    for name, hours in missing.items():
        if hours:
            (rep.say if name == "HGT:0C isotherm" else rep.problem)(f"{name}: missing at {len(hours)} hours, e.g. {hours[:8]}")
        else:
            rep.say(f"{name}: found at every needed hour")
    rep.say(f"hours where more than one APCP '0-N' record matched: {duplicates} (their values must agree; checked on a full run)")
    try:
        jobs, warnings = gfs.plan_jobs(run, indexes, base=base)
        total = sum(j.length or 0 for j in jobs)
        rep.say(f"full run would download {len(jobs)} messages, {total / 1e6:.1f} MB (last-in-file messages count as 0)")
    except SelectionError as err:
        rep.problem(f"cannot plan a full run: {err}")

    # 2. matched lines and related lines at sample hours; save the index text
    for h in [x for x in GFS_SAMPLE_HOURS if x in indexes]:
        entries = indexes[h]
        (samples / f"gfs-f{h:03d}.idx").write_text("\n".join(e.raw for e in entries) + "\n")
        rep.say(f"-- f{h:03d}: {len(entries)} lines")
        try:
            for e in gfs_run_total(entries, *gfs.APCP, h):
                rep.say(f"   APCP total  : {e.raw}  (offset {e.offset} length {e.length})")
        except SelectionError as err:
            rep.problem(str(err))
        for var, level in (gfs.CPOFP, ("TMP", "850 mb"), ("HGT", "850 mb"), gfs.HGT0C):
            if h not in gfs.PL_HOURS and var in ("TMP", "HGT"):
                continue  # pressure levels are only needed at the chunk end hours
            try:
                e = gfs_instant(entries, var, level, h)
                rep.say(f"   {var}:{level:<12}: {e.raw}  (offset {e.offset} length {e.length})")
            except SelectionError as err:
                (rep.say if var == "HGT" and level == "0C isotherm" else rep.problem)(str(err))
        related = sorted({(e.var, e.level, e.timerange) for e in entries if e.var in GFS_RELATED_VARS or (e.var == "HGT" and not e.level.endswith(" mb"))})
        for var, level, tr in related[:25]:
            rep.say(f"   related     : {var}:{level}:{tr}")

    # 3. download and decode one message per field type at f024
    h = next((x for x in gfs.PL_HOURS if x >= 24), gfs.PL_HOURS[-1])  # f024 when it exists
    entries, url = indexes[h], gfs.file_url(run, h, base)
    rep.say(f"-- downloading one message per field at f{h:03d} from {url}")
    try:
        for e in gfs_run_total(entries, *gfs.APCP, h)[:1]:
            _try_decode(rep, http, "APCP total", url, e.offset, e.length, expect(units=gfs.APCP_UNITS, step_type="accum", start_h=0, end_h=h, type_of_level="surface"))
        e = gfs_instant(entries, *gfs.CPOFP, h)
        _try_decode(rep, http, "CPOFP", url, e.offset, e.length, expect(units=gfs.CPOFP_UNITS, step_type="instant", end_h=h, type_of_level="surface"))
        e = gfs_instant(entries, "TMP", "850 mb", h)
        _try_decode(rep, http, "TMP 850", url, e.offset, e.length, expect(units=gfs.TMP_UNITS, step_type="instant", end_h=h, type_of_level="isobaricInhPa", level=850))
        e = gfs_instant(entries, "HGT", "850 mb", h)
        _try_decode(rep, http, "HGT 850", url, e.offset, e.length, expect(units=gfs.HGT_UNITS, step_type="instant", end_h=h, type_of_level="isobaricInhPa", level=850))
        try:
            e = gfs_instant(entries, *gfs.HGT0C, h)
            _try_decode(rep, http, "HGT 0C isotherm", url, e.offset, e.length, lambda d: None)
        except SelectionError:
            pass
    except SelectionError as err:
        rep.problem(str(err))
    return rep


def probe_ecmwf(http: HttpLike, roots: list[tuple[str, str]], now: datetime, only: datetime | None, out: Path, workers: int) -> Report:
    rep = Report()
    rep.say("== ECMWF IFS oper 0.25 (open data) ==")
    found = ecmwf_open.find_complete_run(http, roots, now, only)
    if not found:
        rep.problem(f"no complete ECMWF run found on any of {[n for n, _ in roots]}")
        return rep
    run, name, root, available = found
    rep.say(f"run {run:%Y-%m-%d %H}Z complete on {name} ({root}); 360h .index Last-Modified/availableAt {available:%Y-%m-%d %H:%M}Z ({(available - run).total_seconds() / 3600:.2f} h after cycle time)")
    samples = out / "probe" / "samples"
    samples.mkdir(parents=True, exist_ok=True)
    candidates = ecmwf_open.roots_with_run(http, roots, run, now) or [(name, root, available)]
    indexes = None
    for i, (cname, croot, _avail) in enumerate(candidates):
        try:
            indexes = ecmwf_open._fetch_indexes(http, croot, run, ecmwf_open.STEPS, workers)
            if i:
                rep.say(f"NOTE: the first server failed; indexes were read from {cname} instead (the real run falls back the same way)")
            name, root = cname, croot
            break
        except PipelineError as err:
            if ecmwf_open.is_fetch_failure(err) and i < len(candidates) - 1:
                rep.say(f"WARNING: reading the indexes from {cname} failed ({err}); trying {candidates[i + 1][0]}")
                continue
            rep.problem(f"{cname}: {err}")
            return rep
    if indexes is None:
        return rep
    rep.say(f"index files read: {len(indexes)}; messages per file min/max {min(map(len, indexes.values()))}/{max(map(len, indexes.values()))}")
    bad = 0
    for step in ecmwf_open.STEPS:
        try:
            for p, lt, lv in [("tp", "sfc", None), ("sf", "sfc", None)] + [(q, "pl", lev) for q in ("t", "gh") for lev in ecmwf_open.PRESSURE_LEVELS_HPA]:
                ecmwf_find(indexes[step], p, lt, step, lv)
        except SelectionError as err:
            bad += 1
            if bad <= 3:
                rep.problem(str(err))
    if bad:
        rep.problem(f"{bad} of {len(ecmwf_open.STEPS)} steps lack at least one needed field")
    else:
        rep.say(f"tp, sf, t and gh x {len(ecmwf_open.PRESSURE_LEVELS_HPA)} levels found at all {len(ecmwf_open.STEPS)} steps")
    try:
        jobs = ecmwf_open.plan_jobs(root, run, indexes)
        rep.say(f"full run would download {len(jobs)} messages, {sum(j.length or 0 for j in jobs) / 1e6:.1f} MB")
    except SelectionError as err:
        rep.problem(f"cannot plan a full run: {err}")
    first = indexes[ecmwf_open.STEPS[0]]
    rep.say(f"keys on the first index line: {sorted(json.loads(first[0].raw).keys())}")
    rep.say(f"distinct (param, levtype) in step {ecmwf_open.STEPS[0]}: {sorted({(e.param, e.levtype) for e in first})}")
    for step in [x for x in ECMWF_SAMPLE_STEPS if x in indexes]:
        raw_text = http.get_text(ecmwf_open.index_url(root, run, step))
        (samples / f"ecmwf-{step}h.index").write_text(raw_text)
        entries = parse_ecmwf_index(raw_text)
        rep.say(f"-- step {step}: {len(entries)} lines")
        for p, lt, lv in [("tp", "sfc", None), ("sf", "sfc", None), ("t", "pl", 850), ("gh", "pl", 850)]:
            try:
                e = ecmwf_find(entries, p, lt, step, lv)
                rep.say(f"   {p}/{lt}/{lv}: {e.raw}")
            except SelectionError as err:
                rep.problem(str(err))
    step = next((x for x in ecmwf_open.STEPS if x >= 24), ecmwf_open.STEPS[-1])  # step 24 when it exists
    url = ecmwf_open.data_url(root, run, step)
    rep.say(f"-- downloading one message per field at step {step} from {url}")
    try:
        e = ecmwf_find(indexes[step], "tp", "sfc", step)
        _try_decode(rep, http, "tp", url, e.offset, e.length, expect(units=ecmwf_open.TP_UNITS, step_type="accum", start_h=0, end_h=step, type_of_level="surface", short_name="tp"))
        e = ecmwf_find(indexes[step], "sf", "sfc", step)
        _try_decode(rep, http, "sf", url, e.offset, e.length, expect(units=ecmwf_open.SF_UNITS, step_type="accum", start_h=0, end_h=step, type_of_level="surface", short_name="sf"))
        e = ecmwf_find(indexes[step], "t", "pl", step, 850)
        _try_decode(rep, http, "t 850", url, e.offset, e.length, expect(units=ecmwf_open.T_UNITS, step_type="instant", end_h=step, type_of_level="isobaricInhPa", level=850, short_name="t"))
        e = ecmwf_find(indexes[step], "gh", "pl", step, 850)
        _try_decode(rep, http, "gh 850", url, e.offset, e.length, expect(units=ecmwf_open.GH_UNITS, step_type="instant", end_h=step, type_of_level="isobaricInhPa", level=850, short_name="gh"))
    except SelectionError as err:
        rep.problem(str(err))
    return rep


REPORT_ORDER = ["gfs", "ecmwf", "gem", "icon"]


def save_report(out: Path, reports: dict[str, Report]) -> None:
    """Writes report-<model>.txt per model, report.txt (all models seen so far, in a fixed order) and result.json
    (merged with earlier calls, so the required and the optional models can be probed in separate steps)."""
    d = out / "probe"
    d.mkdir(parents=True, exist_ok=True)
    for m, r in reports.items():
        (d / f"report-{m}.txt").write_text("\n".join(r.lines) + "\n")
    names = sorted((p.stem.removeprefix("report-") for p in d.glob("report-*.txt")), key=lambda m: REPORT_ORDER.index(m) if m in REPORT_ORDER else 99)
    (d / "report.txt").write_text("\n".join(line for m in names for line in (d / f"report-{m}.txt").read_text().splitlines()) + "\n")
    prev: dict = {}
    if (d / "result.json").exists():
        try:
            prev = json.loads((d / "result.json").read_text())
        except ValueError:
            prev = {}
    prev.update({m: r.ok for m, r in reports.items()})
    (d / "result.json").write_text(json.dumps(prev, indent=1) + "\n")
