"""Shared machinery: download jobs (parallel) + decode (serial) + identity checks, and the result containers."""

from __future__ import annotations

import logging

from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from datetime import datetime
from typing import Callable, Iterable, Protocol

import numpy as np

from crop import NX, NY
from decode import Decoded, decode
from errors import PipelineError


class HttpLike(Protocol):  # what net.Http provides; tests pass a fake
    def head(self, url: str): ...
    def get_text(self, url: str) -> str: ...
    def get_range(self, url: str, offset: int, length: int | None) -> bytes: ...
    def get_file(self, url: str, max_bytes: int) -> bytes: ...


LOG = logging.getLogger("engine")


class DataError(PipelineError):
    """Data that arrived fine but is not what the pipeline requires (units, accumulation, completeness...)."""


# --------------------------------------------------------------------------- identity checks


def expect(
    *,
    units: Iterable[str],
    step_type: str | None = None,
    start_h: float | None = None,
    end_h: float | None = None,
    type_of_level: str | None = None,
    level: int | None = None,
    short_name: str | None = None,
) -> Callable[[Decoded], None]:
    """Build a check that a decoded message is the field the index said it was. Every mismatch is an error."""
    allowed = {u.strip() for u in units}

    def check(d: Decoded) -> None:
        k = d.keys
        problems: list[str] = []
        u = (k.get("units") or "").strip()
        if u not in allowed:
            problems.append(f"units {u!r}, expected one of {sorted(allowed)}")
        if step_type is not None and k.get("stepType") != step_type:
            problems.append(f"stepType {k.get('stepType')!r}, expected {step_type!r}")
        if start_h is not None and abs(d.start_hours - start_h) > 1e-6:
            problems.append(f"startStep {d.start_hours} h, expected {start_h}")
        if end_h is not None and abs(d.end_hours - end_h) > 1e-6:
            problems.append(f"endStep {d.end_hours} h, expected {end_h}")
        if type_of_level is not None and k.get("typeOfLevel") != type_of_level:
            problems.append(f"typeOfLevel {k.get('typeOfLevel')!r}, expected {type_of_level!r}")
        if level is not None and k.get("level") != level:
            problems.append(f"level {k.get('level')!r}, expected {level}")
        if short_name is not None and k.get("shortName") != short_name:
            problems.append(f"shortName {k.get('shortName')!r}, expected {short_name!r}")
        if problems:
            raise DataError("; ".join(problems) + f" [{d.summary()}]")

    return check


# --------------------------------------------------------------------------- jobs


@dataclass
class Job:
    """One message to download and decode. By default: a byte range of `url` (GFS, ECMWF) decoded and cropped by
    decode.decode. GEM and ICON have no index files, so their jobs set `fetch` (whole file, plus bz2 for ICON) and
    `decode` (decode_raw + regridding) instead."""

    key: tuple
    url: str
    offset: int
    length: int | None
    expect: Callable[[Decoded], None]
    idx_line: str
    fetch: Callable[[HttpLike], bytes] | None = None
    decode: Callable[[bytes], Decoded] | None = None

    def download(self, http: HttpLike) -> bytes:
        return self.fetch(http) if self.fetch else http.get_range(self.url, self.offset, self.length)

    def decode_bytes(self, buf: bytes) -> Decoded:
        return self.decode(buf) if self.decode else decode(buf)


def run_jobs(
    http: HttpLike,
    jobs: list[Job],
    workers: int,
    on_decoded: Callable[[Job, Decoded], None] | None = None,
) -> dict[tuple, Decoded]:
    """Download messages (byte ranges, or whole files for jobs that say so) in `workers` threads, decode them one at a
    time in the calling thread.

    At most 3*workers downloaded messages wait for decoding. The first failure stops everything and raises.
    """
    results: dict[tuple, Decoded] = {}
    pool = ThreadPoolExecutor(max_workers=max(1, workers))
    pending: dict = {}
    it = iter(jobs)

    def submit_next() -> None:
        job = next(it, None)
        if job is not None:
            pending[pool.submit(job.download, http)] = job

    try:
        for _ in range(max(1, workers) * 3):
            submit_next()
        while pending:
            done, _ = wait(pending, return_when=FIRST_COMPLETED)
            for fut in done:
                job = pending.pop(fut)
                buf = fut.result()
                try:
                    dec = job.decode_bytes(buf)
                    job.expect(dec)
                except PipelineError as err:
                    raise DataError(f"{job.url} [{job.idx_line}]: {err}") from err
                results[job.key] = dec
                if on_decoded:
                    on_decoded(job, dec)
                submit_next()
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    return results


# --------------------------------------------------------------------------- results


@dataclass
class VarData:
    unit: str
    hours: list[int]
    data: np.ndarray  # float32, shape (len(hours), NY, NX)


@dataclass
class RunData:
    model: str
    run: datetime
    available_at: datetime
    source: str  # base URL the data came from
    vars: dict[str, VarData]
    log: list[str] = field(default_factory=list)
    decoded: dict[str, str] = field(default_factory=dict)  # one decoded-message summary per variable
    notes: dict = field(default_factory=dict)  # model-specific counters and ranges
    stats: dict = field(default_factory=dict)
    # Map layers the model can show. A model without a native snowfall field (possible for GEM/ICON) is ["rain"]: no
    # snow_acc is written and the app hides the model from the snow layer. GFS/ECMWF always have both.
    layers: list[str] = field(default_factory=lambda: ["snow", "rain"])


def check_accumulation(name: str, hours: list[int], acc: np.ndarray, tolerance: float = 0.05) -> np.ndarray:
    """Accumulation from run start must not decrease. Differences within -tolerance of 0 are clamped to 0 (the
    returned array is the corrected accumulation); anything lower raises."""
    if acc.shape[1:] != (NY, NX):
        raise DataError(f"{name}: arrays have shape {acc.shape[1:]}, expected {(NY, NX)}")
    out = acc.astype(np.float64).copy()
    prev = np.zeros((NY, NX))
    for i, h in enumerate(hours):
        cur = out[i]
        diff = cur - prev
        worst = np.nanmin(diff) if np.isfinite(diff).any() else 0.0
        if worst < -tolerance:
            iy, ix = np.unravel_index(np.nanargmin(diff), diff.shape)
            raise DataError(
                f"{name}: accumulation decreases by {-worst:.3f} (> {tolerance}) at hour {h}, cell row {iy} col {ix} "
                "(not monotonic; the field is not an accumulation from run start as assumed)"
            )
        small = diff < 0
        if worst < 0:
            LOG.info("%s: clamped %d cells whose accumulation decreased (worst %.3f) at hour %d", name, int(np.count_nonzero(small)), -worst, h)
        cur[small] = prev[small]  # keeps the accumulation non-decreasing
        out[i] = cur
        prev = np.where(np.isfinite(cur), cur, prev)
    return out.astype(np.float32)


def require_finite(name: str, data: np.ndarray, min_fraction: float = 0.95) -> None:
    for i in range(data.shape[0]):
        frac = float(np.isfinite(data[i]).mean())
        if frac < min_fraction:
            raise DataError(f"{name}: only {frac * 100:.1f}% of cells are finite at array index {i}")
