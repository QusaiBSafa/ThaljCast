"""Index files of the two sources.

GFS: the NCEP `.idx` text (one line per GRIB message):
    N:byteOffset:d=YYYYMMDDHH:VAR:LEVEL:TIMERANGE:   (further ":"-separated fields may follow)
A message ends where the next one starts, so its length is the difference of offsets; the last one runs to the
end of the file. Format VERIFIED from wgrib2 documentation examples (docs/direct-pipeline-plan.md 2.1).

ECMWF open data: the `.index` file, one JSON object per line with `_offset` and `_length` (VERIFIED) and the
MARS-style keys `param`, `levtype`, `levelist`, `step`, `type` (key names taken from the ecmwf-opendata client
source, which filters on exactly these).

Nothing here guesses: a selector that matches nothing raises SelectionError listing what is there instead.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass

from errors import PipelineError


class IdxFormatError(PipelineError):
    """The index text is malformed."""


class SelectionError(LookupError, PipelineError):
    """The index has no (or no unambiguous) entry for what we need."""


# --------------------------------------------------------------------------- GFS


@dataclass(frozen=True)
class TimeRange:
    """Parsed GFS time range text, in hours.

    kind "anl": analysis (hour 0). "instant": valid at `end_h` ("6 hour fcst"). "interval": covers
    [start_h, end_h] with statistic `stat` ("acc", "ave", "max", ...). "other": text we do not understand.
    """

    kind: str
    start_h: float | None
    end_h: float | None
    stat: str | None
    text: str


_UNIT_HOURS = {"hour": 1.0, "day": 24.0, "min": 1.0 / 60.0}
_INSTANT = re.compile(r"^(\d+(?:\.\d+)?) (hour|day|min) fcst$")
_INTERVAL = re.compile(r"^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?) (hour|day|min) ([A-Za-z]+) fcst$")


def parse_timerange(text: str) -> TimeRange:
    t = text.strip()
    if t == "anl":
        return TimeRange("anl", 0.0, 0.0, None, t)
    m = _INSTANT.match(t)
    if m:
        h = float(m.group(1)) * _UNIT_HOURS[m.group(2)]
        return TimeRange("instant", h, h, None, t)
    m = _INTERVAL.match(t)
    if m:
        k = _UNIT_HOURS[m.group(3)]
        return TimeRange("interval", float(m.group(1)) * k, float(m.group(2)) * k, m.group(4), t)
    return TimeRange("other", None, None, None, t)


@dataclass(frozen=True)
class GfsEntry:
    n: int
    offset: int
    length: int | None  # None for the last message of the file (to end of file)
    date: str
    var: str
    level: str
    timerange: str
    extra: tuple[str, ...]
    raw: str

    @property
    def tr(self) -> TimeRange:
        return parse_timerange(self.timerange)


def parse_gfs_idx(text: str) -> list[GfsEntry]:
    rows: list[tuple[int, int, str, str, str, str, tuple[str, ...], str]] = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        parts = line.split(":")
        if len(parts) < 6 or not parts[0].isdigit() or not parts[1].isdigit() or not parts[2].startswith("d="):
            raise IdxFormatError(f"not a GFS .idx line: {line!r}")
        rows.append((int(parts[0]), int(parts[1]), parts[2][2:], parts[3], parts[4], parts[5], tuple(p for p in parts[6:] if p != ""), line))
    if not rows:
        raise IdxFormatError("empty .idx")
    entries: list[GfsEntry] = []
    for i, (n, off, date, var, level, tr, extra, raw) in enumerate(rows):
        if i > 0 and off <= rows[i - 1][1]:
            raise IdxFormatError(f"byte offsets are not increasing at line {raw!r}")
        length = rows[i + 1][1] - off if i + 1 < len(rows) else None
        entries.append(GfsEntry(n, off, length, date, var, level, tr, extra, raw))
    return entries


def _describe(entries: list[GfsEntry], var: str) -> str:
    same = [e.raw for e in entries if e.var == var]
    if not same:
        return f"no {var} lines at all ({len(entries)} lines in the index)"
    shown = same[:6]
    return f"{len(same)} {var} lines, e.g. " + " | ".join(shown)


def gfs_instant(entries: list[GfsEntry], var: str, level: str, hour: int) -> GfsEntry:
    """The `VAR:LEVEL:<hour> hour fcst` line (an instantaneous field valid at forecast hour `hour`)."""
    found = [e for e in entries if e.var == var and e.level == level and e.tr.kind in ("instant", "anl") and e.tr.end_h == float(hour)]
    if hour == 0 and not found:
        found = [e for e in entries if e.var == var and e.level == level and e.tr.kind == "anl"]
    if len(found) != 1:
        raise SelectionError(f"GFS f{hour:03d}: expected exactly one {var}:{level} instantaneous line, found {len(found)}; {_describe(entries, var)}")
    return found[0]


def gfs_run_total(entries: list[GfsEntry], var: str, level: str, hour: int) -> list[GfsEntry]:
    """Accumulation lines `VAR:LEVEL:0-<hour> hour acc fcst` (or `0-<days> day acc fcst`): the run total.

    GFS files carry two APCP records, a 6-hour "bucket" one (e.g. `6-9 hour acc`) and the run-total one
    (`0-9 hour acc`); for hours 1..6 both read `0-N`, so several lines can match. The caller must check that
    their values agree. Raises when none matches.
    """
    found = [
        e
        for e in entries
        if e.var == var and e.level == level and e.tr.kind == "interval" and e.tr.stat == "acc" and e.tr.start_h == 0.0 and e.tr.end_h == float(hour)
    ]
    if not found:
        raise SelectionError(f"GFS f{hour:03d}: no {var}:{level} run-total accumulation line (0-{hour} hour acc); {_describe(entries, var)}")
    return found


# --------------------------------------------------------------------------- ECMWF


@dataclass(frozen=True)
class EcmwfEntry:
    param: str
    levtype: str
    levelist: str | None
    step: str
    offset: int
    length: int
    raw: str


def parse_ecmwf_index(text: str) -> list[EcmwfEntry]:
    out: list[EcmwfEntry] = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError as err:
            raise IdxFormatError(f"not a JSON line in the ECMWF .index: {line[:120]!r}") from err
        if not isinstance(obj, dict):
            raise IdxFormatError(f"ECMWF index line is not an object: {line[:120]!r}")
        off, length = obj.get("_offset"), obj.get("_length")
        if not isinstance(off, int) or not isinstance(length, int) or length <= 0 or off < 0:
            raise IdxFormatError(f"ECMWF index line without a usable _offset/_length: {line[:160]!r}")
        for key in ("param", "levtype", "step"):
            if key not in obj:
                raise IdxFormatError(f"ECMWF index line without key {key!r}: {line[:160]!r}")
        lev = obj.get("levelist")
        out.append(EcmwfEntry(str(obj["param"]), str(obj["levtype"]), None if lev is None else str(lev), str(obj["step"]), off, length, line))
    if not out:
        raise IdxFormatError("empty ECMWF .index")
    return out


def ecmwf_find(entries: list[EcmwfEntry], param: str, levtype: str, step: int, levelist: int | None = None) -> EcmwfEntry:
    found = [
        e
        for e in entries
        if e.param == param and e.levtype == levtype and e.step == str(step) and (levelist is None or e.levelist == str(levelist))
    ]
    if len(found) != 1:
        same = [e.raw for e in entries if e.param == param][:6]
        raise SelectionError(
            f"ECMWF step {step}: expected exactly one entry for param={param} levtype={levtype} levelist={levelist}, found {len(found)}; "
            + (f"{len(same)}+ lines for that param, e.g. " + " | ".join(same) if same else f"no lines for param {param} ({len(entries)} lines in the index)")
        )
    return found[0]
