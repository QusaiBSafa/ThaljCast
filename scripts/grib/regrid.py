"""Regridding onto the ThaljCast domain grid (crop.py: 39 x 31 points, 0.25 degrees, row 0 = north edge) for sources
whose own grid does not contain those points.

  GEM  (0.15 degree regular lat/lon)  -> bilinear interpolation (BilinearPlan, bilinear_to_domain)
  ICON (native icosahedral, ~13 km)   -> mean of the cell centres inside each 0.25 degree box (IconBoxMean)

Both are pure numpy and know nothing about GRIB or HTTP: they take the grid description and the flat value array of a
message. Anything that does not fit (a grid that does not cover the domain, a cell-count or grid-UUID mismatch, a
domain point without any cell nearby) raises GridError and the run is not published.

Why a box mean for ICON: a 0.25 degree cell (about 28 x 24 km here) holds four to six ICON cells (13 km). Their mean is
area-representative, like a 0.25 degree cell of the other models, and conserves precipitation totals. The same
weights apply to every field. (Docs: docs/direct-pipeline-stage2-icon-gem.md section 3.3.)
"""

from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache

import numpy as np

from crop import LAT_NORTH, LON_WEST, NX, NY, STEP, GridError, GridInfo

# A target point may be this many degrees from the nearest ICON cell centre when its box is empty. ICON's cell
# spacing is ~0.12 degrees, so an empty 0.25 degree box means the file is not the grid we think it is.
MAX_NEAREST_DEG = 0.25


def target_lats() -> np.ndarray:
    return LAT_NORTH - STEP * np.arange(NY)


def target_lons() -> np.ndarray:
    return LON_WEST + STEP * np.arange(NX)


# --------------------------------------------------------------------------- bilinear (GEM)


@dataclass(frozen=True)
class BilinearPlan:
    """Row/column indices and weights of every domain point in a regular lat/lon source grid."""

    ni: int
    nj: int
    j0: np.ndarray  # (NY,)
    j1: np.ndarray
    wj: np.ndarray  # weight of j1
    i0: np.ndarray  # (NX,)
    i1: np.ndarray
    wi: np.ndarray  # weight of i1

    @staticmethod
    def build(grid: GridInfo) -> "BilinearPlan":
        eps = 1e-9
        fj = ((target_lats() - grid.lat_first) / grid.dj) if grid.j_scans_positively else ((grid.lat_first - target_lats()) / grid.dj)
        if fj.min() < -eps or fj.max() > grid.nj - 1 + eps:
            raise GridError(f"the grid does not cover latitudes {target_lats().min()}..{target_lats().max()}; {grid.describe()}")
        fj = np.clip(fj, 0.0, grid.nj - 1.0)
        j0 = np.minimum(np.floor(fj + eps).astype(np.int64), grid.nj - 1)
        j1 = np.minimum(j0 + 1, grid.nj - 1)
        wj = np.where(j1 > j0, fj - j0, 0.0)

        glob = abs(grid.ni * grid.di - 360.0) < 1e-6  # the rows go all the way round: the last column neighbours the first
        sign = -1.0 if grid.i_scans_negatively else 1.0
        fi = (((target_lons() - grid.lon_first) * sign) % 360.0) / grid.di
        if not glob and fi.max() > grid.ni - 1 + eps:
            raise GridError(f"the grid does not cover longitudes {target_lons().min()}..{target_lons().max()}; {grid.describe()}")
        i0 = np.floor(fi + eps).astype(np.int64)
        if glob:
            i0 = i0 % grid.ni
            frac = np.clip(fi - np.floor(fi + eps), 0.0, 1.0)
            i1 = (i0 + 1) % grid.ni
        else:
            i0 = np.minimum(i0, grid.ni - 1)
            i1 = np.minimum(i0 + 1, grid.ni - 1)
            frac = np.where(i1 > i0, fi - i0, 0.0)
        # fi sitting numerically on a grid point (frac ~ 1 - eps) is already handled by floor(fi + eps); snap tiny weights
        frac = np.where(frac < 1e-9, 0.0, frac)
        return BilinearPlan(grid.ni, grid.nj, j0, j1, wj, i0, i1, frac)

    def apply(self, values: np.ndarray) -> np.ndarray:
        """Flat source values (scan order, i fastest) -> float32 (NY, NX). NaN if a neighbour with weight > 0 is NaN."""
        if values.size != self.ni * self.nj:
            raise GridError(f"{values.size} values for a {self.ni}x{self.nj} grid")
        a = values.reshape(self.nj, self.ni).astype(np.float64, copy=False)
        wj = self.wj[:, None]
        wi = self.wi[None, :]
        out = np.zeros((NY, NX))
        missing = np.zeros((NY, NX), dtype=bool)
        for jj, wjj in ((self.j0, 1.0 - wj), (self.j1, wj)):
            for ii, wii in ((self.i0, 1.0 - wi), (self.i1, wi)):
                w = wjj * wii
                v = a[np.ix_(jj, ii)]
                use = w > 0.0
                out += np.where(use, w * np.nan_to_num(v, nan=0.0), 0.0)
                missing |= use & np.isnan(v)
        out[missing] = np.nan
        return out.astype(np.float32)


@lru_cache(maxsize=8)
def bilinear_plan(grid: GridInfo) -> BilinearPlan:
    return BilinearPlan.build(grid)


def bilinear_to_domain(values: np.ndarray, grid: GridInfo) -> np.ndarray:
    """Bilinear interpolation of a regular lat/lon field to the domain grid. Handles north-up and south-up rows,
    eastward and westward columns, and longitudes 0..360 or -180..180 (the domain needs no wrap-around, a global grid
    is allowed to wrap)."""
    return bilinear_plan(grid).apply(values)


# --------------------------------------------------------------------------- ICON box mean


def coords_to_degrees(values: np.ndarray, units: str | None, what: str) -> np.ndarray:
    """CLAT/CLON values in degrees. The unit comes from the message's `units` key; radians are converted; anything
    else (or values outside the possible range) is an error rather than a guess."""
    u = (units or "").strip().lower()
    # "degree n" / "degree e" are what DWD's CLAT / CLON files say (VERIFIED by the probe of 2026-12-10)
    if u in ("degrees", "degree", "deg", "degrees_north", "degrees_east", "degree_north", "degree_east", "degrees_n", "degrees_e", "degree n", "degree e"):
        out = np.asarray(values, dtype=np.float64)
    elif u in ("rad", "radian", "radians", "radian_north", "radian_east"):
        out = np.degrees(np.asarray(values, dtype=np.float64))
    else:
        raise GridError(f"{what}: units {units!r}; expected degrees or radians (cell centre coordinates)")
    lim = 90.0 + 1e-6 if what.upper().endswith("CLAT") else 360.0 + 1e-6
    lo = -90.0 - 1e-6 if what.upper().endswith("CLAT") else -180.0 - 1e-6
    fin = out[np.isfinite(out)]
    if fin.size != out.size or fin.max() > lim or fin.min() < lo:
        raise GridError(f"{what}: coordinates outside the possible range after conversion ({fin.min() if fin.size else 'n/a'} .. {fin.max() if fin.size else 'n/a'})")
    return out


@dataclass(frozen=True)
class IconBoxMean:
    """Maps every ICON cell inside the domain to the 0.25 degree target point whose box contains its centre.

    Box of target (row k, col m): latitude in [lat_k - 0.125, lat_k + 0.125), longitude in [lon_m - 0.125, lon_m + 0.125),
    so every cell belongs to exactly one target. A target with no cell uses its nearest cell (at most MAX_NEAREST_DEG away).
    """

    ncells: int  # cells in the full grid
    uuid: str | None  # uuidOfHGrid of the grid file
    cells: np.ndarray  # source cell indices that are used, sorted by target
    target: np.ndarray  # flat (NY*NX) target index of each used cell
    counts: np.ndarray  # (NY*NX,) used cells per target
    nearest_fallbacks: int  # how many targets had an empty box

    @staticmethod
    def build(clat_deg: np.ndarray, clon_deg: np.ndarray, uuid: str | None = None) -> "IconBoxMean":
        if clat_deg.shape != clon_deg.shape or clat_deg.ndim != 1:
            raise GridError(f"CLAT {clat_deg.shape} and CLON {clon_deg.shape} are not two flat arrays of the same length")
        lon = np.mod(clon_deg, 360.0)
        row = np.floor((LAT_NORTH - clat_deg) / STEP + 0.5).astype(np.int64)
        col = np.floor((lon - LON_WEST) / STEP + 0.5).astype(np.int64)
        inside = (row >= 0) & (row < NY) & (col >= 0) & (col < NX)
        cells = np.flatnonzero(inside)
        target = row[cells] * NX + col[cells]
        order = np.argsort(target, kind="stable")
        cells, target = cells[order], target[order]
        counts = np.bincount(target, minlength=NY * NX)

        empty = np.flatnonzero(counts == 0)
        if empty.size:
            # candidates: every cell within MAX_NEAREST_DEG of the domain
            lat0, lat1 = target_lats().min() - MAX_NEAREST_DEG, target_lats().max() + MAX_NEAREST_DEG
            lon0, lon1 = target_lons().min() - MAX_NEAREST_DEG, target_lons().max() + MAX_NEAREST_DEG
            near = np.flatnonzero((clat_deg >= lat0) & (clat_deg <= lat1) & (lon >= lon0) & (lon <= lon1))
            extra_cells, extra_target = [], []
            for t in empty:
                tlat, tlon = LAT_NORTH - STEP * (t // NX), LON_WEST + STEP * (t % NX)
                if near.size == 0:
                    raise GridError(f"no ICON cell centre within {MAX_NEAREST_DEG} degrees of the domain: the grid is not the ICON global grid or CLAT/CLON are wrong")
                d2 = (clat_deg[near] - tlat) ** 2 + ((lon[near] - tlon) * np.cos(np.radians(tlat))) ** 2
                k = int(np.argmin(d2))
                if np.sqrt(d2[k]) > MAX_NEAREST_DEG:
                    raise GridError(f"target point lat {tlat} lon {tlon}: nearest ICON cell centre is {np.sqrt(d2[k]):.3f} degrees away (> {MAX_NEAREST_DEG})")
                extra_cells.append(near[k])
                extra_target.append(t)
            cells = np.concatenate([cells, np.asarray(extra_cells, dtype=np.int64)])
            target = np.concatenate([target, np.asarray(extra_target, dtype=np.int64)])
            order = np.argsort(target, kind="stable")
            cells, target = cells[order], target[order]
            counts = np.bincount(target, minlength=NY * NX)
        return IconBoxMean(int(clat_deg.size), uuid, cells, target, counts, int(empty.size))

    def check_message(self, keys: dict) -> None:
        """The message must be on the grid CLAT/CLON describe: same number of points, same grid UUID when both state one."""
        n = keys.get("numberOfDataPoints")
        if n is not None and int(n) != self.ncells:
            raise GridError(f"message has {n} data points, the ICON grid (CLAT/CLON) has {self.ncells}")
        mine, theirs = _norm_uuid(self.uuid), _norm_uuid(keys.get("uuidOfHGrid"))
        if mine and theirs and mine != theirs:
            raise GridError(f"uuidOfHGrid {theirs} does not match the grid of CLAT/CLON ({mine})")
        if bool(mine) != bool(theirs):
            raise GridError(f"uuidOfHGrid is present on only one of the grid file ({mine or 'none'}) and the message ({theirs or 'none'})")

    def apply(self, values: np.ndarray) -> np.ndarray:
        """Flat ICON values -> float32 (NY, NX): mean of the cells of each box; NaN if any of them is NaN."""
        if values.size != self.ncells:
            raise GridError(f"{values.size} values for a grid of {self.ncells} cells")
        v = values[self.cells].astype(np.float64)
        bad = np.isnan(v)
        total = np.bincount(self.target, weights=np.where(bad, 0.0, v), minlength=NY * NX)
        nbad = np.bincount(self.target, weights=bad.astype(np.float64), minlength=NY * NX)
        mean = total / np.maximum(self.counts, 1)
        mean = np.where(nbad > 0, np.nan, mean)
        return mean.reshape(NY, NX).astype(np.float32)


def _norm_uuid(u) -> str:
    """Normalised UUID text; the all-zero UUID that unset samples carry counts as 'not stated'."""
    if u is None:
        return ""
    s = (u.hex() if isinstance(u, (bytes, bytearray)) else str(u)).strip().lower().replace("-", "")
    return "" if set(s) <= {"0"} else s
