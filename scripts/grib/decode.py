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
# Keys of an unstructured (for example ICON icosahedral) grid. Logged for the probe; numberOfDataPoints and
# uuidOfHGrid are what the ICON reader checks against the CLAT/CLON grid files.
UNSTRUCTURED_KEYS = ["gridType", "numberOfDataPoints", "numberOfValues", "uuidOfHGrid", "numberOfGridUsed", "numberOfGridInReference", "unstructuredGridType", "unstructuredGridSubtype"]
REQUIRED_REGULAR_KEYS = ("gridType", "Ni", "Nj", "latitudeOfFirstGridPointInDegrees", "longitudeOfFirstGridPointInDegrees",
                         "iDirectionIncrementInDegrees", "jDirectionIncrementInDegrees", "jScansPositively", "iScansNegatively")
# Logged for every message so the probe run shows what the real files contain; only some are checked.
FIELD_KEYS = ["shortName", "name", "paramId", "typeOfLevel", "level", "stepType", "startStep", "endStep", "stepRange", "stepUnits", "units", "packingType"]


class DecodeError(PipelineError):
    """The message is damaged or is not what the index said."""


@dataclass
class Decoded:
    values: np.ndarray  # float32, shape (NY, NX), NaN where missing
    keys: dict
    grid: GridInfo | None  # None when the source grid is not a regular lat/lon grid (ICON); see grid_desc
    nbytes: int
    nan_count: int = 0
    log: list[str] = field(default_factory=list)
    grid_desc: str = ""  # replaces grid.describe() in the summary when there is no GridInfo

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
            f"grid[{self.grid.describe() if self.grid else self.grid_desc}] cropped={v.shape[0]}x{v.shape[1]} NaN={self.nan_count} {rng} bytes={self.nbytes}"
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


@dataclass
class RawMessage:
    """One decoded message before any crop or regridding: every value of the source grid, in scan order."""

    values: np.ndarray  # float64, flat, NaN where missing
    keys: dict
    nbytes: int


def decode_raw(buf: bytes) -> RawMessage:
    """Envelope check + ecCodes decode of the whole message, on whatever grid it has. Grid keys are collected for
    regular lat/lon grids (GRID_KEYS) and for unstructured grids (UNSTRUCTURED_KEYS); any other grid type is an error
    for the caller to raise (it knows which grids it can handle)."""
    check_envelope(buf)
    import eccodes  # imported here so that modules and tests that never decode do not need the package

    h = eccodes.codes_new_from_message(bytes(buf))
    if h is None:
        raise DecodeError("ecCodes could not read the message")
    try:
        keys: dict = {}
        try:
            keys["gridType"] = eccodes.codes_get(h, "gridType")
        except eccodes.CodesInternalError:
            raise DecodeError("message has no key gridType") from None
        if keys["gridType"] == "unstructured_grid":
            for k in UNSTRUCTURED_KEYS:
                try:
                    keys[k] = eccodes.codes_get(h, k)
                except eccodes.CodesInternalError:
                    keys[k] = None
        else:
            for k in GRID_KEYS:
                try:
                    keys[k] = eccodes.codes_get(h, k)
                except eccodes.CodesInternalError:
                    if k in REQUIRED_REGULAR_KEYS:
                        raise DecodeError(f"message has no key {k}") from None
        for k in FIELD_KEYS:
            try:
                keys[k] = eccodes.codes_get(h, k)
            except eccodes.CodesInternalError:
                keys[k] = None
        eccodes.codes_set(h, "missingValue", MISSING)
        raw = eccodes.codes_get_values(h)
    finally:
        eccodes.codes_release(h)
    values = np.asarray(raw, dtype=np.float64)
    values = np.where(values >= 9e20, np.nan, values)
    return RawMessage(values=values, keys=keys, nbytes=len(buf))


def decode(buf: bytes) -> Decoded:
    """Regular lat/lon message -> values cropped exactly to the ThaljCast domain (GFS, ECMWF)."""
    raw = decode_raw(buf)
    grid = grid_from_keys(raw.keys)
    if raw.values.size != grid.ni * grid.nj:
        raise DecodeError(f"{raw.values.size} values for a {grid.ni}x{grid.nj} grid")
    cropped = crop_values(raw.values, grid)
    return Decoded(values=cropped, keys=raw.keys, grid=grid, nbytes=raw.nbytes, nan_count=int(np.isnan(cropped).sum()))
