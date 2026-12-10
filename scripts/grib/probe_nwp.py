"""`fetch.py --probe --model gem|icon`: report exactly what the two new sources contain, without publishing anything.

GEM (MSC Datamart) and ICON (DWD open data) publish one field per file and no index, and the author of this code could not
reach either host (docs/direct-pipeline-stage2-icon-gem.md). Their file and directory names, units, accumulation and grids are
therefore read here for the first time. Each probe prints, and saves under <out>/probe/samples/ for the artefact:

  * every directory listing it reads (names, counts, the distinct field/level tokens),
  * the run that was found, where, and the publication delay (Last-Modified of the last file),
  * what the field-name discovery decided, or why it could not (ambiguous or missing names),
  * every candidate precipitation/snow/freezing-level field decoded: ecCodes keys (name, shortName, paramId, units, stepType,
    stepRange, level, packing), grid keys, value range,
  * for the whole run: file count, bytes (HEAD Content-Length), files that are missing,
  * sample GRIB files (size-capped) so that test fixtures can be modelled on them,
  * ICON only: the CLAT/CLON grid files, cell counts, the grid UUID, how many ICON cells fall in each 0.25 degree box, and the
    cycles/runs still on the server (retention).

A PROBLEM line turns the job step red; fetch.py keeps GFS and ECMWF unaffected (they are probed and published separately).
"""

from __future__ import annotations

import re
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import numpy as np

import gem
import icon
from decode import RawMessage, decode_raw
from engine import HttpLike, Job
from errors import PipelineError
from listing import dirs_only, files_only, list_dir
from net import FetchError, NotFound
from probe import Report

SAMPLE_MAX_BYTES = 24 * 1024 * 1024
MAX_SAMPLES = 14
# Field names that might be what we are looking for; every one found is decoded so that the report says what it is.
CANDIDATE_RE = re.compile(r"precip|snow|rain|prate|apcp|swe|wateq|frozen|ptype|freez|zero|hzero|sf\b|tp\b|accum", re.IGNORECASE)


def sample_dir(out: Path) -> Path:
    d = out / "probe" / "samples"
    d.mkdir(parents=True, exist_ok=True)
    return d


def save_text(out: Path, name: str, text: str) -> None:
    (sample_dir(out) / name).write_text(text)


class Samples:
    """Saves GRIB samples up to a count and size limit and says what it did."""

    def __init__(self, out: Path, rep: Report) -> None:
        self.dir, self.rep, self.n = sample_dir(out), rep, 0

    def save(self, name: str, data: bytes) -> None:
        if self.n >= MAX_SAMPLES:
            return
        if len(data) > SAMPLE_MAX_BYTES:
            self.rep.say(f"  (sample {name} not saved: {len(data)} bytes > {SAMPLE_MAX_BYTES})")
            return
        (self.dir / name).write_bytes(data)
        self.n += 1


def summarize_raw(raw: RawMessage) -> str:
    k = raw.keys
    v = raw.values
    fin = v[np.isfinite(v)]
    rng = f"min={fin.min():.5g} max={fin.max():.5g} mean={fin.mean():.5g}" if fin.size else "no finite values"
    parts = [f"{key}={k.get(key)!r}" for key in ("shortName", "name", "paramId", "typeOfLevel", "level", "stepType", "stepRange", "stepUnits", "units", "packingType") if k.get(key) is not None]
    grid = [f"{key}={k[key]!r}" for key in (
        "gridType", "Ni", "Nj", "numberOfDataPoints", "uuidOfHGrid", "numberOfGridUsed", "latitudeOfFirstGridPointInDegrees",
        "longitudeOfFirstGridPointInDegrees", "latitudeOfLastGridPointInDegrees", "longitudeOfLastGridPointInDegrees",
        "iDirectionIncrementInDegrees", "jDirectionIncrementInDegrees", "jScansPositively", "iScansNegatively",
    ) if k.get(key) is not None]
    return f"{' '.join(parts)} | {' '.join(grid)} | values={v.size} NaN={int(np.isnan(v).sum())} {rng} bytes={raw.nbytes}"


def head_all(http: HttpLike, urls: list[str], workers: int) -> list[tuple[str, int, int | None]]:
    def one(url: str) -> tuple[str, int, int | None]:
        try:
            h = http.head(url)
            return url, h.status, h.content_length
        except FetchError:
            return url, -1, None

    with ThreadPoolExecutor(max_workers=max(1, min(workers, 8))) as pool:
        return list(pool.map(one, urls))


def report_sizes(rep: Report, label: str, heads: list[tuple[str, int, int | None]]) -> None:
    missing = [u for u, s, _ in heads if s != 200]
    sizes = [n for _, s, n in heads if s == 200 and n is not None]
    nosize = sum(1 for _, s, n in heads if s == 200 and n is None)
    if sizes:
        rep.say(f"{label}: {len(heads)} files, {len(missing)} missing; {sum(sizes) / 1e6:.1f} MB in total (HEAD Content-Length), per file min/median/max {min(sizes) / 1e6:.2f}/{sorted(sizes)[len(sizes) // 2] / 1e6:.2f}/{max(sizes) / 1e6:.2f} MB; {nosize} without Content-Length")
    else:
        rep.say(f"{label}: {len(heads)} files, {len(missing)} missing; no sizes known")
    if missing:
        rep.problem(f"{label}: {len(missing)} of {len(heads)} needed files do not exist (HEAD not 200), e.g. {missing[:5]}")


def try_job(rep: Report, http: HttpLike, label: str, job: Job, samples: Samples, sample_name: str) -> None:
    t0 = time.time()
    try:
        buf = job.download(http)
        dec = job.decode_bytes(buf)
        rep.say(f"  decoded {label}: {dec.summary()} [{time.time() - t0:.1f}s, {len(buf)} bytes]")
        samples.save(sample_name, buf)
        job.expect(dec)
        rep.say(f"    identity check OK ({label})")
    except PipelineError as err:
        rep.problem(f"{label}: {err}")


def scan_candidates(rep: Report, http: HttpLike, urls: dict[str, str], samples: Samples, limit: int = 12) -> None:
    """Decode (without regridding) every candidate field so that the report says what each one is."""
    for name, url in list(urls.items())[:limit]:
        try:
            buf = http.get_file(url, 96 * 1024 * 1024)
            if name.endswith(".bz2"):
                buf = icon.bunzip(buf)
            raw = decode_raw(buf)
            rep.say(f"  candidate {name}: {summarize_raw(raw)}")
            samples.save(name.removesuffix(".bz2"), buf)
        except PipelineError as err:
            rep.say(f"  candidate {name}: could not be read ({err})")


# --------------------------------------------------------------------------- GEM


def probe_gem(http: HttpLike, now: datetime, only: datetime | None, out: Path, workers: int, bases: list[tuple[str, str]] | None = None) -> Report:
    rep = Report()
    rep.say("== Canada GEM, GDPS 0.15 (MSC Datamart) ==")
    rep.say("Nothing about GEM's file names beyond the readme's example was known when this was written; this report is the first look.")
    samples = Samples(out, rep)

    # 1. find the newest run's last-hour directory, trying every plausible tree
    found = None
    for run in [only] if only else gem.candidate_runs(now):
        for name, root in gem.roots_for(run, now, bases):
            url = gem.hour_dir(root, run, gem.MAX_HOUR)
            try:
                names = list_dir(http, url)
            except NotFound:
                rep.say(f"  {url}/ -> not found")
                continue
            except FetchError as err:
                rep.say(f"  {url}/ -> failed: {err}")
                continue
            files = files_only(names)
            mine = [n for n in files if (p := gem.parse_name(n)) and p.ymd == run.strftime("%Y%m%d") and p.hh == run.strftime("%H")]
            rep.say(f"  {url}/ -> {len(names)} entries, {len(files)} files, {len(mine)} match the documented pattern for run {gem.run_key(run)}")
            if not mine and files:
                rep.say(f"    first entries (the pattern may have changed): {files[:12]}")
            if mine:
                found = (run, name, root, names)
                break
        if found:
            break
    if not found:
        rep.problem("no run directory with files matching the documented GEM name pattern found (see the lines above for what was listed)")
        return rep
    run, root_name, root, names = found
    rep.say(f"run {run:%Y-%m-%d %H}Z found in tree {root_name}: {root}")
    save_text(out, f"gem-listing-PT{gem.MAX_HOUR:03d}H.txt", "\n".join(names) + "\n")

    # 2. everything in the last-hour directory, by field/level token
    parsed = [p for p in (gem.parse_name(n) for n in files_only(names)) if p]
    unparsed = [n for n in files_only(names) if not gem.parse_name(n)]
    pairs = Counter((p.var, p.lvl) for p in parsed)
    rep.say(f"-- hour {gem.MAX_HOUR}: {len(parsed)} files parse, {len(unparsed)} do not{' (e.g. ' + ', '.join(unparsed[:6]) + ')' if unparsed else ''}")
    by_var: dict[str, list[str]] = {}
    for (var, lvl), n in sorted(pairs.items()):
        by_var.setdefault(var, []).append(lvl if n == 1 else f"{lvl}x{n}")
    for var, lvls in by_var.items():
        shown = ", ".join(lvls[:40]) + (f", ... ({len(lvls)} levels)" if len(lvls) > 40 else "")
        rep.say(f"   VAR {var:<40} levels: {shown}")

    # a mid-run directory for comparison (does it have the same fields?)
    mid = max(h for h in gem.PL_HOURS if h <= 24)  # 24 h; a shorter hour table only in tests
    mid_names: list[str] = []
    try:
        mid_names = list_dir(http, gem.hour_dir(root, run, mid))
        save_text(out, f"gem-listing-PT{mid:03d}H.txt", "\n".join(mid_names) + "\n")
        mid_pairs = Counter((p.var, p.lvl) for p in (gem.parse_name(n) for n in files_only(mid_names)) if p)
        rep.say(f"-- hour {mid}: {len(mid_names)} entries; token pairs only at {mid} h: {sorted(set(mid_pairs) - set(pairs))[:10]}; only at {gem.MAX_HOUR} h: {sorted(set(pairs) - set(mid_pairs))[:10]}")
    except PipelineError as err:
        rep.problem(f"listing hour {mid}: {err}")

    # 3. what the discovery decides
    tokens = None
    try:
        tokens = gem.discover_tokens(names)
        rep.say(f"discovery: precip={tokens.precip} snow={tokens.snow} t={tokens.t_var} gh={tokens.gh_var} -> layers {tokens.layers}")
        for n in tokens.notes:
            rep.say(f"  NOTE: {n}")
    except PipelineError as err:
        rep.problem(f"field-name discovery failed: {err}")

    # 4. publication delay, mirror, sizes of the whole run
    if tokens:
        head = http.head(gem.file_url(root, run, *tokens.precip, gem.MAX_HOUR))
        if head.last_modified:
            rep.say(f"publication: the {gem.MAX_HOUR} h precipitation file has Last-Modified {head.last_modified:%Y-%m-%d %H:%M}Z, {(head.last_modified - run).total_seconds() / 3600:.2f} h after cycle time")
        else:
            rep.say(f"publication: no Last-Modified header on the {gem.MAX_HOUR} h precipitation file (HTTP {head.status})")
        for mname, mroot in gem.roots_for(run, now, bases):
            if mname.split("/")[0] != root_name.split("/")[0] and mname.endswith(run.strftime("%Y%m%d")):
                h = http.head(gem.file_url(mroot, run, *tokens.precip, gem.MAX_HOUR))
                rep.say(f"mirror {mname}: {gem.MAX_HOUR} h precipitation file HTTP {h.status}")
        jobs = gem.plan_jobs(root, run, tokens)
        report_sizes(rep, "full run", head_all(http, [j.url for j in jobs], workers))

    # 5. decode every candidate precipitation/snow-like field at hour 24 (whatever its name), then the planned ones
    cand = {n: f"{gem.hour_dir(root, run, mid)}/{n}" for n in files_only(mid_names) if (p := gem.parse_name(n)) and CANDIDATE_RE.search(p.var) and not p.lvl.lower().startswith("isbl")}
    rep.say(f"-- {len(cand)} candidate precipitation/snow-like files at hour {mid}: {sorted({gem.parse_name(n).var for n in cand})}")
    scan_candidates(rep, http, cand, samples)
    if tokens:
        rep.say(f"-- planned fields at hour {mid} (the identity checks the real run applies)")
        planned = {j.key: j for j in gem.plan_jobs(root, run, tokens)}
        for key in [("precip", mid), ("snow", mid), ("t850", mid), ("gh850", mid)]:
            if key in planned:
                try_job(rep, http, f"{key[0]} {mid} h", planned[key], samples, planned[key].url.rsplit("/", 1)[-1])
            elif key[0] == "snow":
                rep.say("   snow: no native snowfall file selected; nothing to decode (GEM would be rain-only)")
    return rep


# --------------------------------------------------------------------------- ICON


def crawl_listing(http: HttpLike, url: str, depth: int, rep: Report, out: Path, indent: int = 2, limit: int = 40, fan_out: int = 6) -> None:
    """Print the entries of `url` and, `depth` levels down, of up to `fan_out` of its sub-directories (those that look
    like ICON/global directories first). Every listing is also saved under the probe artifact."""
    pad = "  " * indent
    try:
        names = list_dir(http, url)
    except PipelineError as err:
        rep.say(f"{pad}{url} -> {err}")
        return
    shown = names[:limit]
    rep.say(f"{pad}{url} -> {len(names)} entries: {shown}{' ...' if len(names) > limit else ''}")
    save_text(out, "icon-crawl-" + re.sub(r"[^A-Za-z0-9]+", "_", url.split("//", 1)[-1]).strip("_")[:120] + ".txt", "\n".join(names) + "\n")
    if depth <= 1:
        return
    # directories that hint at the global ICON model first, then the rest in listing order (sort is stable)
    subdirs = sorted(dirs_only(names), key=lambda d: not re.search(r"icon|global|grib|v\d", d, re.IGNORECASE))
    for d in subdirs[:fan_out]:
        crawl_listing(http, f"{url.rstrip('/')}/{d.strip('/')}", depth - 1, rep, out, indent + 1, limit, fan_out)


def crawl_icon_v1(http: HttpLike, rep: Report, out: Path) -> None:
    """DWD's 2026 layout is `weather/nwp/v1/m/icon/p/<PARAMETER>/r/<run>/...`. List every parameter folder, then look inside
    the run folders of the parameters we need (total precipitation, snow, temperature, geopotential) so the next run can
    pin file names. A handful of requests, not a crawl of the whole tree."""
    base = f"{icon.DWD_BASE}/weather/nwp/v1/m/icon/p"
    try:
        params = [n.strip("/") for n in list_dir(http, base)]
    except PipelineError as err:
        rep.say(f"  {base} -> {err}")
        return
    rep.say(f"  {base} -> {len(params)} parameter folders: {params}")
    save_text(out, "icon-v1-parameters.txt", "\n".join(params) + "\n")
    wanted = [p for p in params if re.search(r"^(TOT_PREC|SNOW|RAIN|H_SNOW|W_SNOW|T|FI|PMSL|T_2M|TD_2M|HSURF|CLAT|CLON|RELHUM)", p)]
    rep.say(f"  looking inside: {wanted}")
    for name in wanted[:24]:
        try:
            runs = [n.strip("/") for n in list_dir(http, f"{base}/{name}/r")]
        except PipelineError as err:
            rep.say(f"    {name}/r -> {err}")
            continue
        if not runs:
            rep.say(f"    {name}/r -> empty")
            continue
        latest = sorted(runs)[-1]
        rep.say(f"    {name}/r -> runs {runs}")
        try:
            files = list_dir(http, f"{base}/{name}/r/{latest}")
        except PipelineError as err:
            rep.say(f"      {name}/r/{latest} -> {err}")
            continue
        rep.say(f"      {name}/r/{latest} -> {len(files)} entries: first {files[:6]} last {files[-3:]}")
        save_text(out, f"icon-v1-{name}-{latest}.txt".replace(":", "-"), "\n".join(files) + "\n")


def probe_icon(http: HttpLike, now: datetime, only: datetime | None, out: Path, workers: int, root: str | None = None) -> Report:
    rep = Report()
    rep.say("== DWD ICON global (opendata.dwd.de) ==")
    rep.say("DWD announced a feed migration for about 30 November 2026; the layout after it was not readable when this was written.")
    samples = Samples(out, rep)

    # 1. root
    trail: list[str] = []
    try:
        if root is None:
            root, trail = icon.discover_root(http)
        else:
            trail = [f"root given: {root}"]
    except PipelineError as err:
        rep.problem(str(err))
        # The old `icon/grib` path is gone after DWD's 2026 migration: look around. A bounded crawl (depth 3, at most 6
        # sub-directories per level, so about 45 requests) of the listings, so the next run can pin the new layout.
        rep.say("  crawling the new layout (weather/nwp/v1/m/icon was found by the previous probe):")
        crawl_icon_v1(http, rep, out)
        return rep
    for line in trail:
        rep.say(f"  {line}")
    rep.say(f"root: {root}")
    save_text(out, "icon-root-trail.txt", "\n".join(trail) + "\n")

    # 2. cycles, parameter directories, retention (every cycle folder, TOT_PREC run ids)
    needed = [icon.DIR_PRECIP, icon.DIR_SNOW_GSP, icon.DIR_SNOW_CON, icon.DIR_T, icon.DIR_FI, icon.DIR_CLAT, icon.DIR_CLON]
    runs_seen: dict[str, list[str]] = {}
    for hh in ("00", "06", "12", "18"):
        try:
            names = list_dir(http, f"{root}/{hh}")
        except NotFound:
            rep.say(f"  {root}/{hh}/ -> not found")
            continue
        pdirs = dirs_only(names)
        save_text(out, f"icon-{hh}-dirs.txt", "\n".join(names) + "\n")
        rep.say(f"  {root}/{hh}/ -> {len(pdirs)} parameter directories; needed present: {[d for d in needed if d in pdirs]}; needed absent: {[d for d in needed if d not in pdirs]}")
        if hh == "00":
            rep.say(f"    all directories (cycle 00): {pdirs}")
            for d in pdirs:
                if re.search(r"snow|prec|zero|frz|freez|^tot", d, re.IGNORECASE) and d not in needed:
                    try:
                        sample = files_only(list_dir(http, f"{root}/{hh}/{d}"))
                        rep.say(f"    related directory {d}/: {len(sample)} files, e.g. {sample[:2]}")
                    except PipelineError:
                        pass
        if icon.DIR_PRECIP in pdirs:
            try:
                ids = sorted({p.run for p in (icon.parse_name(n) for n in files_only(list_dir(http, f"{root}/{hh}/{icon.DIR_PRECIP}"))) if p})
                runs_seen[hh] = ids
            except PipelineError as err:
                rep.say(f"    tot_prec listing failed: {err}")
    rep.say(f"retention: TOT_PREC run ids on the server per cycle folder: {runs_seen} (now {now:%Y-%m-%d %H:%M}Z)")

    # 3. name samples and coverage per needed parameter for the newest candidate run
    run = None
    for cand_run in [only] if only else icon.candidate_runs(now):
        hh = cand_run.strftime("%H")
        key = icon.run_key(cand_run)
        if key not in runs_seen.get(hh, []):
            rep.say(f"  run {key}: not in {root}/{hh}/{icon.DIR_PRECIP}/")
            continue
        run = cand_run
        break
    if run is None:
        rep.problem("no 00/12 UTC run found among the candidates (see retention line above)")
        return rep
    key, hh = icon.run_key(run), run.strftime("%H")
    rep.say(f"-- candidate run {key}")
    try:
        lay = icon.read_layout(http, root, hh, needed[:-2])
    except PipelineError as err:
        rep.problem(f"reading the layout: {err}")
        return rep
    for d, files in lay.files.items():
        save_text(out, f"icon-{hh}-{d}-listing.txt", "\n".join(f.name for f in files) + "\n")
        mine = [f for f in files if f.run == key]
        kinds = Counter((f.kind, f.param, f.level is not None) for f in mine)
        hours = sorted({f.hour for f in mine if f.hour is not None})
        rep.say(f"   {d}/: {len(files)} parsed files, {len(mine)} of run {key}; kind/param/with-level {dict(kinds)}; hours {hours[:3]}..{hours[-3:]} ({len(hours)})")
        rep.say(f"      e.g. {[f.name for f in mine[:2]]}")
        levels = sorted({f.level for f in mine if f.level is not None})
        if levels:
            rep.say(f"      pressure levels listed: {levels}")
    cov_problem = False
    for label, d, param, kind, lvl, need in (
        [("TOT_PREC", icon.DIR_PRECIP, "TOT_PREC", "single-level", None, icon.PRECIP_HOURS)]
        + [(n.upper(), n, n.upper(), "single-level", None, icon.PRECIP_HOURS) for n in (icon.DIR_SNOW_GSP, icon.DIR_SNOW_CON) if n in lay.files]
        + [(f"{n.upper()} {lev} hPa", n, n.upper(), "pressure-level", lev, icon.PL_HOURS) for n in (icon.DIR_T, icon.DIR_FI) for lev in icon.PRESSURE_LEVELS_HPA]
    ):
        have = icon._hours_of(lay.files.get(d, []), key, param, kind, lvl)
        miss = icon._missing(have, need)
        if miss:
            cov_problem = True
            rep.problem(f"{label}: {len(miss)} of {len(need)} needed hours missing from the listing, e.g. {miss[:6]}")
    if not cov_problem:
        rep.say("coverage: every needed parameter, level and hour is listed")
    for n in (icon.DIR_SNOW_GSP, icon.DIR_SNOW_CON):
        if n not in lay.param_dirs:
            rep.say(f"NOTE: no {n}/ directory: {'ICON would be published for the rain layer only' if icon.DIR_SNOW_GSP not in lay.param_dirs and icon.DIR_SNOW_CON not in lay.param_dirs else 'ONLY ONE snow directory exists: the run would fail closed'}")

    # 4. resolve (the same code the real run uses), delay, sizes
    try:
        found = icon.resolve_run(http, root, run)
    except PipelineError as err:
        rep.problem(f"resolve_run: {err}")
        return rep
    if found is None:
        rep.problem(f"run {key} is not complete according to resolve_run (see coverage above)")
        return rep
    rep.say(f"run {key} resolved; layers {found.layers}; grid files {found.clat.name} / {found.clon.name} (folder {found.grid_dir_hh})")
    rep.say(f"publication: TOT_PREC {icon.MAX_HOUR} h Last-Modified {found.available_at:%Y-%m-%d %H:%M}Z, {(found.available_at - run).total_seconds() / 3600:.2f} h after cycle time")
    decoder_box = None

    # 5. the native grid
    try:
        for d, f in ((icon.DIR_CLAT, found.clat), (icon.DIR_CLON, found.clon)):
            raw_bytes = http.get_file(found.url(d, f, found.grid_dir_hh), icon.MAX_COMPRESSED_BYTES)
            samples.save(f.name, raw_bytes)
            raw = decode_raw(icon.bunzip(raw_bytes) if f.compressed else raw_bytes)
            fin = raw.values[np.isfinite(raw.values)]
            rep.say(f"  grid file {d}: {summarize_raw(raw)}; min {fin.min():.5g} max {fin.max():.5g}")
        decoder_box = icon.load_grid(http, found)
        b = decoder_box
        rep.say(f"  ICON grid: {b.ncells} cells, uuid {b.uuid}; {b.cells.size} cells fall in the domain's 0.25 degree boxes ({int(b.counts.min())}..{int(b.counts.max())} per box, mean {b.counts.mean():.2f}); {b.nearest_fallbacks} boxes filled from the nearest cell")
    except PipelineError as err:
        rep.problem(f"grid: {err}")

    jobs: list[Job] = []
    if decoder_box is not None:
        jobs = icon.plan_jobs(found, icon.make_decoder(decoder_box))
    else:
        rep.say("  (no regridder: the data messages are only inspected, not interpolated)")
    urls = [found.url(d, f) for d, mapping in ((icon.DIR_PRECIP, found.precip), (icon.DIR_SNOW_GSP, found.snow_gsp or {}), (icon.DIR_SNOW_CON, found.snow_con or {})) for f in (mapping[h] for h in icon.PRECIP_HOURS if h in mapping)]
    urls += [found.url(d, f) for d, per in ((icon.DIR_T, found.t), (icon.DIR_FI, found.fi)) for lev in icon.PRESSURE_LEVELS_HPA for f in (per[lev][h] for h in icon.PL_HOURS)]
    report_sizes(rep, "full run", head_all(http, urls, workers))

    # 6. decode one message per field type (real jobs), plus candidates and HZEROCL as diagnostics
    mid = max(h for h in icon.PL_HOURS if h <= 24)
    rep.say(f"-- one message per field at hour {mid} (the identity checks the real run applies)")
    planned = {j.key: j for j in jobs}
    for k in [("precip", mid), ("snow_gsp", mid), ("snow_con", mid), ("t850", mid), ("fi850", mid)]:
        if k in planned:
            try_job(rep, http, f"{k[0]} {mid} h", planned[k], samples, planned[k].idx_line.removesuffix(".bz2"))
    diag = {}
    for d in ("hzerocl", "snowlmt"):
        if d in lay.param_dirs:
            try:
                fs = [p for p in (icon.parse_name(n) for n in files_only(list_dir(http, f"{root}/{hh}/{d}"))) if p and p.run == key and p.hour == mid]
                if fs:
                    diag[fs[0].name] = f"{root}/{hh}/{d}/{fs[0].name}"
            except PipelineError:
                pass
    if diag:
        rep.say("-- diagnostic fields (not used by the pipeline)")
        scan_candidates(rep, http, diag, samples)
    return rep
