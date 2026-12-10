"""Canada GEM, global deterministic (GDPS, 0.15 degree regular lat/lon) from the MSC Datamart.

STATUS: written against documentation only. The sandbox that wrote this could not reach dd.weather.gc.ca, so no byte
of GEM data has been read. What is VERIFIED (docs/direct-pipeline-stage2-icon-gem.md section 2.1): the URL tree
`.../model_gdps/15km/{HH}/{hhh}/`, the file name pattern
`{YYYYMMDD}T{HH}Z_MSC_GDPS_{VAR}_{LVLTYPE-LVL}_LatLon0.15_PT{hhh}H.grib2`, one field per file, runs 00/12, hours
000..084 hourly then 3-hourly to 240, a 2400 x 1201 grid with longitudes 0..359.85, and the tokens `GeopotentialHeight`
and `IsbL-xxxx` (pressure level in hPa) from the readme's example. EVERYTHING ELSE is discovered at run time:

  * which directory tree holds the run (`today/` or the dated tree of the run date or the next day, or the HPFX mirror),
  * the VAR tokens for precipitation, snowfall, temperature (from the directory listing of the last forecast hour),
  * whether a native snowfall field exists at all (no field => GEM is published for the rain layer only),
  * units, accumulation (from run start), step and grid of every decoded message (identity checks below).

Anything ambiguous or missing fails closed with the list of what was seen; `probe.py` prints that list. After the first
probe run, pin the names in NAME_OVERRIDES and delete nothing else.

Usage policy (VERIFIED, usage-policy page): directory listings must not be used to watch for new data. fetch.py is run a
handful of times a day by a workflow and reads at most ~6 listings per run to find the run and the file names.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

import numpy as np

from crop import GridError, grid_from_keys
from decode import Decoded, decode_raw
from engine import DataError, HttpLike, Job, RunData, VarData, check_accumulation, expect, require_finite, run_jobs
from listing import files_only, list_dir
from net import FetchError, NotFound
from regrid import bilinear_to_domain

LOG = logging.getLogger("gem")

MODEL = "gem"
DD_BASE = "https://dd.weather.gc.ca"
HPFX_BASE = "https://hpfx.collab.science.gc.ca"
TREE = "model_gdps/15km"  # VERIFIED (GDPS Datamart readme)
GRID_NI, GRID_NJ, GRID_D = 2400, 1201, 0.15  # VERIFIED (readme)
MAX_HOUR = 240
PRESSURE_LEVELS_HPA = [1000, 925, 850, 700]  # same as scripts/ingest/freezing.ts

# Hours with accumulated precipitation / snowfall: every 3 h (hourly files to 84 h exist but 3-hourly steps are all the
# chunks need; 3-hourly files after 84 h are VERIFIED).
PRECIP_HOURS = list(range(3, MAX_HOUR + 1, 3))
# Chunk end hours (scripts/ingest/build.ts, clipped at 240 h): 3-hourly to 168, 6-hourly after.
PL_HOURS = list(range(3, 169, 3)) + list(range(174, MAX_HOUR + 1, 6))

# Fill from the first probe run if the automatic choice below is ambiguous or wrong: {"precip": "<VAR token>", ...}.
NAME_OVERRIDES: dict[str, str] = {}

# Units as reported by ecCodes' `units` key (ASSUMED; a mismatch is an error and the probe prints the real ones).
PRECIP_UNITS = {"kg m**-2", "kg m-2", "mm"}
SNOW_UNITS = PRECIP_UNITS
# VERIFIED by the second real probe (2026-12-10): MSC's `Precip-Accum` carries a local GRIB parameter that ecCodes cannot name
# (paramId 0, shortName and units "unknown"), while `Snow-Accum` decodes as tsnowp in kg m**-2. The precipitation field is
# therefore also accepted with units "unknown" (its documented unit is kg m-2 = mm, and values looked right: max 32 mm /
# mean 1 mm at 24 h). The guard against a wrong unit is `assemble`: snow may not exceed precipitation, and the run-start
# accumulation, step and grid are still checked.
PRECIP_UNITS_ACCEPTED = PRECIP_UNITS | {"unknown"}
T_UNITS = {"K"}
GH_UNITS = {"gpm", "m"}
# Accumulations are lossy-packed; ECMWF's (CCSDS) showed a 0.06 mm decrease in the first real run, so decreases up to
# this size are clamped to 0 and larger ones fail the run. No evidence yet for GEM: tighten after the first full run
# (check_accumulation logs every clamp with its size).
ACC_TOLERANCE_MM = 0.25
# Snowfall water equivalent can not exceed total precipitation: two lossy fields may disagree by about a tolerance each.
SNOW_EXCESS_TOLERANCE_MM = 0.5
MAX_FILE_BYTES = 96 * 1024 * 1024  # a global 0.15 degree field is ~2.9 M values; a megabyte or a few. Larger is wrong.

FILE_RE = re.compile(
    r"^(?P<ymd>\d{8})T(?P<hh>\d{2})Z_MSC_GDPS_(?P<var>.+)_(?P<lvl>[^_]+)_LatLon0\.15_PT(?P<hhh>\d{3})H\.grib2$"
)


@dataclass(frozen=True)
class GemFile:
    name: str
    ymd: str
    hh: str
    var: str
    lvl: str
    hour: int


def parse_name(name: str) -> GemFile | None:
    m = FILE_RE.match(name)
    return GemFile(name, m["ymd"], m["hh"], m["var"], m["lvl"], int(m["hhh"])) if m else None


def run_key(run: datetime) -> str:
    return run.strftime("%Y%m%d%H")


def file_name(run: datetime, var: str, lvl: str, hour: int) -> str:
    return f"{run.strftime('%Y%m%d')}T{run.strftime('%H')}Z_MSC_GDPS_{var}_{lvl}_LatLon0.15_PT{hour:03d}H.grib2"


def hour_dir(root: str, run: datetime, hour: int) -> str:
    return f"{root}/{run.strftime('%H')}/{hour:03d}"


def file_url(root: str, run: datetime, var: str, lvl: str, hour: int) -> str:
    return f"{hour_dir(root, run, hour)}/{file_name(run, var, lvl, hour)}"


def pl_level(lev: int) -> str:
    return f"IsbL-{lev:04d}"  # pattern of the readme's example (IsbL-0350)


def candidate_runs(now: datetime, count: int = 6) -> list[datetime]:
    now = now.astimezone(timezone.utc)
    cycle = now.replace(minute=0, second=0, microsecond=0, hour=12 if now.hour >= 12 else 0)
    return [cycle - timedelta(hours=12 * i) for i in range(count)]


def roots_for(run: datetime, now: datetime, bases: list[tuple[str, str]] | None = None) -> list[tuple[str, str]]:
    """[(name, root URL)] where the run may be: the dated tree of the run date and of the day after (files of a 12 UTC run
    can land after midnight; which date the tree uses is not documented), `today/` when it is still today, HPFX as a mirror."""
    bases = bases or [("dd", DD_BASE), ("hpfx", HPFX_BASE)]
    ymd = run.strftime("%Y%m%d")
    nxt = (run + timedelta(days=1)).strftime("%Y%m%d")
    out: list[tuple[str, str]] = []
    for name, base in bases:
        if name == "dd" and run.date() == now.astimezone(timezone.utc).date():
            out.append(("dd/today", f"{base}/today/{TREE}"))
        out.append((f"{name}/{ymd}", f"{base}/{ymd}/WXO-DD/{TREE}"))
        out.append((f"{name}/{nxt}", f"{base}/{nxt}/WXO-DD/{TREE}"))
    return out


# --------------------------------------------------------------------------- discovery of the file names


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.lower())


_PRECIP_EXCLUDE = ("rate", "conv", "largescale", "stratif", "type", "prob", "frac", "freez", "ice", "snow", "rain", "depth", "cover", "evap", "flux", "vapo")
_SNOW_EXCLUDE = ("depth", "cover", "dens", "melt", "ice", "albedo", "age", "temp", "frac", "prob", "rate", "ground", "drift")
_T_EXCLUDE = ("dew", "wet", "pot", "virt", "soil", "skin", "surface", "max", "min")


def _is_precip(var: str) -> bool:
    n = _norm(var)
    return ("precip" in n or n == "apcp") and not any(x in n for x in _PRECIP_EXCLUDE)


def _is_snow(var: str) -> bool:
    n = _norm(var)
    return "snow" in n and not any(x in n for x in _SNOW_EXCLUDE)


def _is_temp(var: str) -> bool:
    n = _norm(var)
    return n in ("airtemp", "airtemperature", "temperature", "temp", "tmp") and not any(x in n for x in _T_EXCLUDE)


def _is_height(var: str) -> bool:
    return _norm(var) in ("geopotentialheight", "hgt", "gh", "height")


@dataclass
class Tokens:
    """File name parts of every field, found in the listing of the last forecast hour."""

    precip: tuple[str, str]  # (VAR token, level token)
    snow: tuple[str, str] | None  # None: no native snowfall field found => rain layer only
    t_var: str
    gh_var: str
    notes: list[str] = field(default_factory=list)

    @property
    def layers(self) -> list[str]:
        return ["snow", "rain"] if self.snow else ["rain"]


def _pick(role: str, found: dict[str, set[str]], override: str | None) -> tuple[str, set[str]] | None:
    """The single VAR token of a role, or None if there is none. Several tokens: error that lists them."""
    if override:
        if override not in found:
            raise DataError(f"GEM: NAME_OVERRIDES says {role} = {override!r}, but the listing has no such VAR token (has: {sorted(found)})")
        return override, found[override]
    if len(found) > 1:
        # MSC publishes the run accumulation as `Precip-Accum` next to period sums `Precip-Accum6h/12h/24h` (and 1h/3h at some
        # hours), seen in the first real probe. When exactly one token is the plain name and all others are its period
        # variants, the plain one is the accumulation from the run start.
        plain = [t for t in found if all(o == t or re.fullmatch(re.escape(t) + r"\d+h", o) for o in found)]
        if len(plain) == 1:
            return plain[0], found[plain[0]]
        raise DataError(f"GEM: ambiguous {role} file names, VAR tokens {sorted(found)}; pin one in gem.NAME_OVERRIDES[{role!r}]")
    return next(iter(found.items())) if found else None


def discover_tokens(names: list[str], hour: int | None = None) -> Tokens:
    """Classify the files of one forecast-hour directory. Needs precipitation and, on pressure levels, temperature and
    geopotential height. Snowfall is optional (its absence is reported, not guessed around)."""
    hour = MAX_HOUR if hour is None else hour
    parsed = [p for p in (parse_name(n) for n in files_only(names)) if p and p.hour == hour]
    if not parsed:
        shown = ", ".join(files_only(names)[:8]) or "(empty listing)"
        raise DataError(f"GEM: no file in the listing matches the documented name pattern for hour {hour:03d} (first entries: {shown})")
    ov = NAME_OVERRIDES

    def by_var(pred, lvl_ok) -> dict[str, set[str]]:
        out: dict[str, set[str]] = {}
        for p in parsed:
            if pred(p.var) and lvl_ok(p.lvl):
                out.setdefault(p.var, set()).add(p.lvl)
        return out

    not_pl = lambda l: not l.lower().startswith("isbl")  # noqa: E731
    is_pl = lambda l: l.lower().startswith("isbl")  # noqa: E731
    precip = _pick("precip", by_var(_is_precip, not_pl) if "precip" not in ov else {p.var: {p.lvl} for p in parsed if p.var == ov["precip"] and not_pl(p.lvl)}, ov.get("precip"))
    if precip is None:
        raise DataError(f"GEM: no precipitation file at hour {hour:03d}; VAR/level tokens seen: {sorted({(p.var, p.lvl) for p in parsed})}")
    p_var, p_lvls = precip
    if len(p_lvls) != 1:
        raise DataError(f"GEM: precipitation {p_var!r} has several level tokens {sorted(p_lvls)}; cannot tell which is the surface field")
    snow = _pick("snow", by_var(_is_snow, not_pl) if "snow" not in ov else {p.var: {p.lvl} for p in parsed if p.var == ov["snow"] and not_pl(p.lvl)}, ov.get("snow"))
    notes: list[str] = []
    snow_t: tuple[str, str] | None = None
    if snow is None:
        notes.append(f"no native snowfall file found among {len(parsed)} files at hour {hour:03d} (VAR tokens: {sorted({p.var for p in parsed})}); GEM will be published for the rain layer only")
    else:
        s_var, s_lvls = snow
        if len(s_lvls) != 1:
            raise DataError(f"GEM: snowfall {s_var!r} has several level tokens {sorted(s_lvls)}")
        snow_t = (s_var, next(iter(s_lvls)))

    def pl_var(role: str, pred) -> str:
        want = {pl_level(l) for l in PRESSURE_LEVELS_HPA}
        found: dict[str, set[str]] = {}
        for p in parsed:
            if is_pl(p.lvl) and (pred(p.var) or p.var == ov.get(role)):
                found.setdefault(p.var, set()).add(p.lvl)
        picked = _pick(role, found, ov.get(role))
        if picked is None:
            raise DataError(f"GEM: no {role} file on pressure levels at hour {hour:03d}; pressure-level VAR tokens seen: {sorted({p.var for p in parsed if is_pl(p.lvl)})}")
        var, lvls = picked
        if not want <= lvls:
            raise DataError(f"GEM: {role} {var!r} lacks pressure levels {sorted(want - lvls)} (has {sorted(lvls)})")
        return var

    return Tokens(precip=(p_var, next(iter(p_lvls))), snow=snow_t, t_var=pl_var("t", _is_temp), gh_var=pl_var("gh", _is_height), notes=notes)


# --------------------------------------------------------------------------- finding a run


@dataclass
class GemRun:
    run: datetime
    root_name: str
    root: str
    available_at: datetime
    tokens: Tokens
    listing: list[str]  # entries of the last-hour directory, for the log


def find_complete_run(http: HttpLike, now: datetime, only: datetime | None = None, bases: list[tuple[str, str]] | None = None) -> GemRun | None:
    """Newest run whose last-hour directory exists (and holds the fields we need). Reads the listing of that one
    directory per candidate location; availableAt is the Last-Modified of the precipitation file there."""
    for run in [only] if only else candidate_runs(now):
        for name, root in roots_for(run, now, bases):
            url = hour_dir(root, run, MAX_HOUR)
            try:
                names = list_dir(http, url)
            except NotFound:
                LOG.info("gem %s: %s -> not found (not on %s)", run_key(run), url, name)
                continue
            except FetchError as err:
                LOG.warning("gem %s: listing %s failed: %s", run_key(run), url, err)
                continue
            if not any((p := parse_name(n)) and p.ymd == run.strftime("%Y%m%d") and p.hh == run.strftime("%H") for n in names):
                LOG.info("gem %s: %s exists but holds no file of this run (%d entries)", run_key(run), url, len(names))
                continue
            tokens = discover_tokens(names)
            head = http.head(file_url(root, run, *tokens.precip, MAX_HOUR))
            if not head.exists:
                LOG.info("gem %s: the %d h precipitation file is listed but HEAD says HTTP %s", run_key(run), MAX_HOUR, head.status)
                continue
            lm = head.last_modified
            if lm is None:
                LOG.warning("gem %s: no Last-Modified on the %d h precipitation file; using the current time as availableAt", run_key(run), MAX_HOUR)
            return GemRun(run, name, root, lm or now, tokens, names)
    return None


# --------------------------------------------------------------------------- decoding one message


def decode_gem(buf: bytes) -> Decoded:
    """Whole-file GEM message -> values interpolated to the domain grid. The grid must be the documented one."""
    raw = decode_raw(buf)
    grid = grid_from_keys(raw.keys)
    if (grid.ni, grid.nj) != (GRID_NI, GRID_NJ) or abs(grid.di - GRID_D) > 1e-9 or abs(grid.dj - GRID_D) > 1e-9:
        raise GridError(f"GEM grid is {grid.describe()}, expected {GRID_NI}x{GRID_NJ} at {GRID_D} degrees")
    if raw.values.size != grid.ni * grid.nj:
        raise GridError(f"{raw.values.size} values for a {grid.ni}x{grid.nj} grid")
    out = bilinear_to_domain(raw.values, grid)
    return Decoded(values=out, keys=raw.keys, grid=grid, nbytes=raw.nbytes, nan_count=int(np.isnan(out).sum()))


def _fetch(url: str):
    return lambda http: http.get_file(url, MAX_FILE_BYTES)


def plan_jobs(root: str, run: datetime, tokens: Tokens) -> list[Job]:
    jobs: list[Job] = []

    def add(key, var, lvl, hour, check):
        url = file_url(root, run, var, lvl, hour)
        jobs.append(Job(key, url, 0, None, check, f"{var}/{lvl}/PT{hour:03d}H", fetch=_fetch(url), decode=decode_gem))

    for h in PRECIP_HOURS:
        add(("precip", h), *tokens.precip, h, expect(units=PRECIP_UNITS_ACCEPTED, step_type="accum", start_h=0, end_h=h))
        if tokens.snow:
            add(("snow", h), *tokens.snow, h, expect(units=SNOW_UNITS, step_type="accum", start_h=0, end_h=h))
    for h in PL_HOURS:
        for lev in PRESSURE_LEVELS_HPA:
            add((f"t{lev}", h), tokens.t_var, pl_level(lev), h, expect(units=T_UNITS, step_type="instant", end_h=h, type_of_level="isobaricInhPa", level=lev))
            add((f"gh{lev}", h), tokens.gh_var, pl_level(lev), h, expect(units=GH_UNITS, step_type="instant", end_h=h, type_of_level="isobaricInhPa", level=lev))
    return jobs


# --------------------------------------------------------------------------- assembling the run


def assemble(results: dict[tuple, Decoded], have_snow: bool) -> tuple[dict[str, VarData], dict]:
    def stack(kind: str, hours: list[int]) -> np.ndarray:
        missing = [h for h in hours if (kind, h) not in results]
        if missing:
            raise DataError(f"missing decoded {kind} for hours {missing[:5]}")
        return np.stack([results[(kind, h)].values for h in hours])

    precip = check_accumulation("precip_acc", PRECIP_HOURS, stack("precip", PRECIP_HOURS), ACC_TOLERANCE_MM)
    require_finite("precip_acc", precip)
    out: dict[str, VarData] = {"precip_acc": VarData("mm", PRECIP_HOURS, precip)}
    notes: dict = {"grid_method": "bilinear, 0.15 degree to 0.25 degree", "snow": "native snowfall water equivalent" if have_snow else "none: no native snowfall field; rain layer only"}
    if have_snow:
        snow = check_accumulation("snow_acc", PRECIP_HOURS, stack("snow", PRECIP_HOURS), ACC_TOLERANCE_MM)
        require_finite("snow_acc", snow)
        excess = float(np.nanmax(snow - precip))
        notes["snow_minus_precip_max_mm"] = round(excess, 3)
        if excess > SNOW_EXCESS_TOLERANCE_MM:
            raise DataError(
                f"snow_acc exceeds precip_acc by {excess:.2f} mm (> {SNOW_EXCESS_TOLERANCE_MM}): the snowfall field is not a water-equivalent accumulation of the same precipitation"
            )
        out["snow_acc"] = VarData("mm", PRECIP_HOURS, snow)
    for lev in PRESSURE_LEVELS_HPA:
        out[f"t{lev}"] = VarData("C", PL_HOURS, (stack(f"t{lev}", PL_HOURS) - np.float32(273.15)).astype(np.float32))
        out[f"gh{lev}"] = VarData("m", PL_HOURS, stack(f"gh{lev}", PL_HOURS))
    return out, notes


def fetch_run(http: HttpLike, found: GemRun, workers: int) -> RunData:
    """Download, decode and assemble one GEM run. Raises on anything unexpected."""
    tokens = found.tokens
    for n in tokens.notes:
        LOG.warning("gem %s: %s", run_key(found.run), n)
    jobs = plan_jobs(found.root, found.run, tokens)
    LOG.info("gem %s: downloading %d files from %s (precip %s, snow %s, t %s, gh %s)", run_key(found.run), len(jobs), found.root_name, tokens.precip, tokens.snow, tokens.t_var, tokens.gh_var)
    summaries: dict[str, str] = {}

    def first_of_kind(job: Job, dec: Decoded) -> None:
        if job.key[0] not in summaries:
            summaries[job.key[0]] = f"{job.idx_line} -> {dec.summary()}"
            LOG.info("gem %s: first %s: %s", run_key(found.run), job.key[0], summaries[job.key[0]])

    results = run_jobs(http, jobs, workers, first_of_kind)
    variables, notes = assemble(results, tokens.snow is not None)
    notes["tokens"] = {"precip": list(tokens.precip), "snow": list(tokens.snow) if tokens.snow else None, "t": tokens.t_var, "gh": tokens.gh_var, "notes": tokens.notes}
    notes["root"] = found.root_name
    log = [j.url.rsplit("/", 1)[-1] for j in jobs]
    return RunData(MODEL, found.run, found.available_at, f"{found.root_name}: {found.root}", variables, log=log, decoded=summaries, notes=notes, layers=tokens.layers)
