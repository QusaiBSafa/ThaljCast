"""Decode one GRIB2 message with ecCodes: integrity checks, key extraction, crop to the domain.

ecCodes is only imported when a message is decoded, so the index/crop/planning code and its tests run without it.
Decoding is not run from several threads at once (ecCodes' thread safety depends on how it was built); the
downloads are what runs in parallel.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from crop import GridInfo, crop_values, grid_from_keys
from errors import PipelineError

MISSING = 9.999e20

GRID_KEYS = [
    "gridType",
    "Ni",
    "Nj",
    "latitudeOfFirstGridPointInDegrees",
    "longitudeOfFirstGridPointInDegrees",
    "latitudeOfLastGridPointInDegrees",
    "longitudeOfLastGridPointInDegrees",
    "iDirectionIncrementInDegrees",
    "jDirectionIncrementInDegrees",
    "jScansPositively",
    "iScansNegatively",
    "jPointsAreConsecutive",
    "alternativeRowScanning",
]
# Logged for every message so the probe run shows what the real files contain; only some are checked.
FIELD_KEYS = ["shortName", "name", "paramId", "typeOfLevel", "level", "stepType", "startStep", "endStep", "stepRange", "stepUnits", "units", "packingType"]


class DecodeError(PipelineError):
    """The message is damaged or is not what the index said."""


@dataclass
class Decoded:
    values: np.ndarray  # float32, shape (NY, NX), NaN where missing
    keys: dict
    grid: GridInfo
    nbytes: int
    nan_count: int = 0
    log: list[str] = field(default_factory=list)

    @property
    def start_hours(self) -> float:
        return self._hours("startStep")

    @property
    def end_hours(self) -> float:
        return self._hours("endStep")

    def _hours(self, key: str) -> float:
        unit = self.keys.get("stepUnits")
        factor = {0: 1 / 60, 1: 1.0, 2: 24.0}.get(unit if isinstance(unit, int) else -1)
        if factor is None:
            raise DecodeError(f"unsupported stepUnits {unit!r} (only minute/hour/day are handled)")
        return float(self.keys[key]) * factor

    def summary(self) -> str:
        v = self.values
        fin = v[np.isfinite(v)]
        rng = f"min={fin.min():.4g} max={fin.max():.4g} mean={fin.mean():.4g}" if fin.size else "no finite values"
        k = self.keys
        return (
            f"shortName={k.get('shortName')} name={k.get('name')!r} paramId={k.get('paramId')} typeOfLevel={k.get('typeOfLevel')} level={k.get('level')} "
            f"stepType={k.get('stepType')} stepRange={k.get('stepRange')} units={k.get('units')!r} packing={k.get('packingType')} "
            f"grid[{self.grid.describe()}] cropped={v.shape[0]}x{v.shape[1]} NaN={self.nan_count} {rng} bytes={self.nbytes}"
        )


def check_envelope(buf: bytes) -> None:
    """A complete, single GRIB2 message: 'GRIB' ... '7777', edition 2, section-0 total length equal to what we got."""
    if len(buf) < 20 or buf[:4] != b"GRIB":
        raise DecodeError(f"does not start with GRIB (got {buf[:8]!r}, {len(buf)} bytes)")
    if buf[7] != 2:
        raise DecodeError(f"GRIB edition {buf[7]}, expected 2")
    total = int.from_bytes(buf[8:16], "big")
    if total != len(buf):
        raise DecodeError(f"section 0 says {total} bytes, downloaded {len(buf)} (byte range does not cover exactly one message)")
    if buf[-4:] != b"7777":
        raise DecodeError("does not end with 7777")


def decode(buf: bytes) -> Decoded:
    check_envelope(buf)
    import eccodes  # imported here so that modules and tests that never decode do not need the package

    h = eccodes.codes_new_from_message(bytes(buf))
    if h is None:
        raise DecodeError("ecCodes could not read the message")
    try:
        keys: dict = {}
        for k in GRID_KEYS:
            try:
                keys[k] = eccodes.codes_get(h, k)
            except eccodes.CodesInternalError:
                if k in ("gridType", "Ni", "Nj", "latitudeOfFirstGridPointInDegrees", "longitudeOfFirstGridPointInDegrees",
                         "iDirectionIncrementInDegrees", "jDirectionIncrementInDegrees", "jScansPositively", "iScansNegatively"):
                    raise DecodeError(f"message has no key {k}") from None
        for k in FIELD_KEYS:
            try:
                keys[k] = eccodes.codes_get(h, k)
            except eccodes.CodesInternalError:
                keys[k] = None
        grid = grid_from_keys(keys)
        eccodes.codes_set(h, "missingValue", MISSING)
        raw = eccodes.codes_get_values(h)
    finally:
        eccodes.codes_release(h)
    values = np.asarray(raw, dtype=np.float64)
    values = np.where(values >= 9e20, np.nan, values)
    if values.size != grid.ni * grid.nj:
        raise DecodeError(f"{values.size} values for a {grid.ni}x{grid.nj} grid")
    cropped = crop_values(values, grid)
    return Decoded(values=cropped, keys=keys, grid=grid, nbytes=len(buf), nan_count=int(np.isnan(cropped).sum()))
