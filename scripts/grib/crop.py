"""Crop a global (or regional) regular lat/lon GRIB grid to the ThaljCast domain by exact index selection.

The domain and the 0.25 degree spacing must match scripts/ingest/grid.ts (DOMAIN, makeGrid(0.25)): 39 rows
(37.0 .. 27.5, north to south) by 31 columns (32.5 .. 40.0, west to east). The TS reader re-checks the grid it
finds in meta.json against its own, so a mismatch fails there too.

All target points are multiples of 0.25 degrees, so nothing is interpolated: each target point must coincide
with a source grid point (within a small tolerance) or the crop fails. The grid origin and scan direction are
always taken from the message keys, never assumed (GFS runs lon 0 -> 359.75; ECMWF open data is believed to run
-180 -> 179.75 but that is only an assumption).
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from errors import PipelineError

LAT_NORTH, LAT_SOUTH = 37.0, 27.5
LON_WEST, LON_EAST = 32.5, 40.0
STEP = 0.25
NY = round((LAT_NORTH - LAT_SOUTH) / STEP) + 1  # 39
NX = round((LON_EAST - LON_WEST) / STEP) + 1  # 31
GRID_META = {"lat0": LAT_NORTH, "lon0": LON_WEST, "dlat": -STEP, "dlon": STEP, "ny": NY, "nx": NX}

# How far (in cells) a target point may be from a source grid point before we call the grids incompatible.
TOLERANCE_CELLS = 1e-3


class GridError(PipelineError):
    """The message's grid is not one we can crop exactly."""


@dataclass(frozen=True)
class GridInfo:
    ni: int
    nj: int
    lat_first: float
    lon_first: float
    di: float
    dj: float
    j_scans_positively: bool
    i_scans_negatively: bool

    def describe(self) -> str:
        return (
            f"{self.ni}x{self.nj} first=({self.lat_first},{self.lon_first}) "
            f"d=({self.di},{self.dj}) jScansPositively={int(self.j_scans_positively)} iScansNegatively={int(self.i_scans_negatively)}"
        )


def grid_from_keys(keys: dict) -> GridInfo:
    """Validate and convert the ecCodes keys of a message (see decode.GRID_KEYS)."""
    if keys["gridType"] != "regular_ll":
        raise GridError(f"gridType is {keys['gridType']!r}, only regular_ll is supported")
    if int(keys.get("jPointsAreConsecutive", 0)) != 0:
        raise GridError("jPointsAreConsecutive=1 is not supported")
    if int(keys.get("alternativeRowScanning", 0)) != 0:
        raise GridError("alternativeRowScanning=1 is not supported")
    g = GridInfo(
        ni=int(keys["Ni"]),
        nj=int(keys["Nj"]),
        lat_first=float(keys["latitudeOfFirstGridPointInDegrees"]),
        lon_first=float(keys["longitudeOfFirstGridPointInDegrees"]),
        di=float(keys["iDirectionIncrementInDegrees"]),
        dj=float(keys["jDirectionIncrementInDegrees"]),
        j_scans_positively=bool(int(keys["jScansPositively"])),
        i_scans_negatively=bool(int(keys["iScansNegatively"])),
    )
    if g.ni < 2 or g.nj < 2 or g.di <= 0 or g.dj <= 0:
        raise GridError(f"implausible grid {g.describe()}")
    # The stated last point must agree with first + increments, or the increment keys are not what we think.
    lat_last = g.lat_first + (g.nj - 1) * g.dj * (1 if g.j_scans_positively else -1)
    if "latitudeOfLastGridPointInDegrees" in keys and abs(lat_last - float(keys["latitudeOfLastGridPointInDegrees"])) > 1e-3:
        raise GridError(f"latitude of the last point {keys['latitudeOfLastGridPointInDegrees']} disagrees with first+increments ({lat_last}); {g.describe()}")
    if "longitudeOfLastGridPointInDegrees" in keys:
        lon_last = g.lon_first + (g.ni - 1) * g.di * (-1 if g.i_scans_negatively else 1)
        if abs(((lon_last - float(keys["longitudeOfLastGridPointInDegrees"]) + 180.0) % 360.0) - 180.0) > 1e-3:
            raise GridError(f"longitude of the last point {keys['longitudeOfLastGridPointInDegrees']} disagrees with first+increments ({lon_last}); {g.describe()}")
    return g


def _index(value: float, tol: float, what: str) -> int:
    i = round(value)
    if abs(value - i) > tol:
        raise GridError(f"{what}: target point is {value:.4f} cells from the grid origin, not on a grid point")
    return i


def crop_indices(grid: GridInfo) -> tuple[np.ndarray, np.ndarray]:
    """Row indices (north to south) and column indices (west to east) of the target points in the source array."""
    if abs(grid.di - STEP) > 1e-6 or abs(grid.dj - STEP) > 1e-6:
        raise GridError(f"grid spacing is ({grid.di}, {grid.dj}), expected {STEP}; {grid.describe()}")
    rows = np.empty(NY, dtype=np.int64)
    for k in range(NY):
        lat = LAT_NORTH - k * STEP
        offset = (lat - grid.lat_first) if grid.j_scans_positively else (grid.lat_first - lat)
        rows[k] = _index(offset / grid.dj, TOLERANCE_CELLS, f"latitude {lat}")
    cols = np.empty(NX, dtype=np.int64)
    for k in range(NX):
        lon = LON_WEST + k * STEP
        delta = (grid.lon_first - lon) if grid.i_scans_negatively else (lon - grid.lon_first)
        cols[k] = _index((delta % 360.0) / grid.di, TOLERANCE_CELLS, f"longitude {lon}")
    if rows.min() < 0 or rows.max() >= grid.nj:
        raise GridError(f"the grid does not cover latitudes {LAT_SOUTH}..{LAT_NORTH}; {grid.describe()}")
    if cols.min() < 0 or cols.max() >= grid.ni:
        raise GridError(f"the grid does not cover longitudes {LON_WEST}..{LON_EAST}; {grid.describe()}")
    return rows, cols


def crop_values(values: np.ndarray, grid: GridInfo) -> np.ndarray:
    """Flat GRIB values (scan order, i fastest) -> float32 array of shape (NY, NX), row 0 = north edge."""
    if values.size != grid.ni * grid.nj:
        raise GridError(f"{values.size} values for a {grid.ni}x{grid.nj} grid")
    rows, cols = crop_indices(grid)
    out = values.reshape(grid.nj, grid.ni)[np.ix_(rows, cols)].astype(np.float32)
    if out.shape != (NY, NX):
        raise GridError(f"cropped shape {out.shape}, expected {(NY, NX)}")
    return out
