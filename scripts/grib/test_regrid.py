"""Regridding on SYNTHETIC grids (random/regular cell centres built in the tests); no GRIB, no network."""

import numpy as np
import pytest

from crop import LAT_NORTH, LAT_SOUTH, LON_EAST, LON_WEST, NX, NY, STEP, GridError, GridInfo
from regrid import IconBoxMean, bilinear_to_domain, coords_to_degrees, target_lats, target_lons

LA, LO = np.meshgrid(target_lats(), target_lons(), indexing="ij")


def linear(lat, lon):
    return 3.0 * lat - 2.0 * lon + 7.0


def regional(di, dj, lat_first, lon_first, nj, ni, j_pos=False, i_neg=False):
    g = GridInfo(ni, nj, lat_first, lon_first, di, dj, j_pos, i_neg)
    lats = lat_first + np.arange(nj) * dj * (1 if j_pos else -1)
    lons = lon_first + np.arange(ni) * di * (-1 if i_neg else 1)
    la, lo = np.meshgrid(lats, lons, indexing="ij")
    return g, la, lo


# --------------------------------------------------------------------------- bilinear


@pytest.mark.parametrize("j_pos,i_neg", [(False, False), (True, False), (False, True), (True, True)])
def test_bilinear_reproduces_a_linear_field_exactly_in_every_scan_order(j_pos, i_neg):
    # 0.15 degree grid around the domain; 0.25 is not a multiple of 0.15, so no point sits on a grid node (except a few)
    lat_first = 25.05 if j_pos else 39.0
    lon_first = 41.4 if i_neg else 30.0
    g, la, lo = regional(0.15, 0.15, lat_first, lon_first, 100, 80, j_pos, i_neg)
    out = bilinear_to_domain(linear(la, lo).reshape(-1), g)
    assert out.shape == (NY, NX) and out.dtype == np.float32
    assert np.allclose(out, linear(LA, LO), atol=2e-4)


def test_bilinear_on_a_global_0_360_grid_like_gem():
    # the real GEM grid is 2400 x 1201, lon 0..359.85, 0.15 degrees; use its exact geometry with a linear field
    g = GridInfo(2400, 1201, 90.0, 0.0, 0.15, 0.15, False, False)
    lats = 90.0 - np.arange(1201) * 0.15
    lons = np.arange(2400) * 0.15
    field = (3.0 * lats[:, None] - 2.0 * lons[None, :] + 7.0).reshape(-1)
    out = bilinear_to_domain(field, g)
    assert np.allclose(out, linear(LA, LO), atol=2e-3)  # float64 field, float32 result
    assert out[0, 0] == pytest.approx(linear(LAT_NORTH, LON_WEST), abs=2e-3)
    assert out[-1, -1] == pytest.approx(linear(LAT_SOUTH, LON_EAST), abs=2e-3)


def test_bilinear_on_a_minus180_to_180_grid_gives_the_same_answer_as_0_360():
    g1, la, lo = regional(0.15, 0.15, 39.0, 30.0, 100, 80)
    field = (np.sin(la) * np.cos(lo)).reshape(-1)
    base = bilinear_to_domain(field, g1)
    # same points addressed with a first longitude of -330 (equivalent) must not matter either
    g2 = GridInfo(80, 100, 39.0, 30.0 - 360.0, 0.15, 0.15, False, False)
    assert np.allclose(bilinear_to_domain(field, g2), base, atol=1e-6)


def test_bilinear_at_grid_nodes_returns_the_node_value_and_never_reads_zero_weight_neighbours():
    # 0.25 grid == target points: interpolation must be the identity even where the 'next' node is NaN
    g, la, lo = regional(0.25, 0.25, 38.0, 31.0, 48, 40)
    vals = linear(la, lo)
    vals[la == 27.25] = np.nan  # the row just south of the domain edge (27.5): zero weight everywhere
    assert np.isnan(vals).any()
    out = bilinear_to_domain(vals.reshape(-1), g)
    assert np.allclose(out, linear(LA, LO), atol=1e-4) and np.isfinite(out).all()


def test_bilinear_nan_neighbour_gives_nan():
    g, la, lo = regional(0.15, 0.15, 39.0, 30.0, 100, 80)
    vals = linear(la, lo)
    vals[27, 40] = np.nan  # about 34.95 N, 36.0 E
    out = bilinear_to_domain(vals.reshape(-1), g)
    assert 0 < np.isnan(out).sum() <= 4


def test_bilinear_rejects_a_grid_that_does_not_cover_the_domain_and_a_wrong_value_count():
    g, la, lo = regional(0.15, 0.15, 36.0, 30.0, 30, 80)  # only 36 .. 31.65 N
    with pytest.raises(GridError, match="does not cover latitudes"):
        bilinear_to_domain(linear(la, lo).reshape(-1), g)
    g, la, lo = regional(0.15, 0.15, 39.0, 30.0, 100, 40)  # up to 35.85 E only
    with pytest.raises(GridError, match="does not cover longitudes"):
        bilinear_to_domain(linear(la, lo).reshape(-1), g)
    g, la, lo = regional(0.15, 0.15, 39.0, 30.0, 100, 80)
    with pytest.raises(GridError, match="values for a 80x100 grid"):
        bilinear_to_domain(np.zeros(10), g)


# --------------------------------------------------------------------------- ICON box mean


def synthetic_icon(n=40000, seed=1):
    """Random cell centres over 20..45 N, 25..50 E (about 27 per square degree is not ICON-like; 40000 gives ~64 cells per
    square degree, i.e. a few per 0.25 degree box)."""
    rng = np.random.default_rng(seed)
    return rng.uniform(20.0, 45.0, n), rng.uniform(25.0, 50.0, n)


def test_constant_field_stays_constant():
    clat, clon = synthetic_icon()
    box = IconBoxMean.build(clat, clon, "abc")
    out = box.apply(np.full(clat.size, 3.5))
    assert out.shape == (NY, NX) and np.allclose(out, 3.5)


def test_every_cell_belongs_to_exactly_one_box_and_means_are_exact():
    # a regular 0.0625 degree lattice of cell centres (16 per box) offset so that no centre sits on a box edge
    lat1 = np.arange(26.5 + 0.03, 38.5, 0.0625)
    lon1 = np.arange(31.5 + 0.03, 41.5, 0.0625)
    la, lo = np.meshgrid(lat1, lon1, indexing="ij")
    clat, clon = la.reshape(-1), lo.reshape(-1)
    box = IconBoxMean.build(clat, clon)
    assert box.nearest_fallbacks == 0 and set(np.unique(box.counts)) == {16}
    assert len(np.unique(box.cells)) == box.cells.size  # no cell used twice
    # value = cell latitude: the mean over a symmetric box is the target latitude (to the lattice offset)
    out = box.apply(clat)
    assert np.allclose(out, LA + 0.0, atol=0.0625)
    # value = index of the target the cell is nearest to is not needed: use a field that is constant per box
    row = np.floor((LAT_NORTH - clat) / STEP + 0.5)
    col = np.floor((clon - LON_WEST) / STEP + 0.5)
    per_box = (row * 1000 + col)
    sel = (row >= 0) & (row < NY) & (col >= 0) & (col < NX)
    field = np.where(sel, per_box, 0.0)
    got = box.apply(field)
    want = np.arange(NY)[:, None] * 1000.0 + np.arange(NX)[None, :]
    assert np.allclose(got, want)


def test_known_cells_give_known_means():
    # one target point (row 2, col 3 -> lat 36.5, lon 33.25) with three cells in its box and cells elsewhere
    clat = np.array([36.55, 36.45, 36.40, 10.0, 36.5])
    clon = np.array([33.20, 33.30, 33.25, 33.25, 40.0])
    vals = np.array([1.0, 2.0, 6.0, 99.0, 5.0])
    # the other 1208 targets are empty: give them far-away nearest candidates by adding a filler lattice
    la, lo = np.meshgrid(np.arange(27.0, 38.0, 0.2), np.arange(32.0, 41.0, 0.2), indexing="ij")
    clat = np.concatenate([clat, la.reshape(-1) + 0.013])
    clon = np.concatenate([clon, lo.reshape(-1) + 0.017])
    vals = np.concatenate([vals, np.full(la.size, 100.0)])
    box = IconBoxMean.build(clat, clon)
    out = box.apply(vals)
    # target (2, 3) also holds some filler cells; check against a direct computation
    in_box = (np.abs(clat - 36.5) <= 0.125) & (np.abs(clon - 33.25) <= 0.125)
    in_box &= ~((clat == 36.5 + 0.125) | (clon == 33.25 + 0.125))
    assert out[2, 3] == pytest.approx(vals[in_box].mean(), rel=1e-5)
    assert {1.0, 2.0, 6.0} <= set(vals[in_box])


def test_empty_box_uses_the_nearest_cell_and_far_away_cells_are_an_error():
    # cell centres on a 0.2 degree lattice leave some 0.25 degree boxes empty; the nearest cell fills them
    la, lo = np.meshgrid(np.arange(26.0, 39.0, 0.3), np.arange(31.0, 42.0, 0.3), indexing="ij")
    clat, clon = la.reshape(-1), lo.reshape(-1)
    box = IconBoxMean.build(clat, clon)
    assert box.nearest_fallbacks > 0 and (box.counts >= 1).all()
    assert np.isfinite(box.apply(clat)).all()
    # a grid whose nearest cell is more than MAX_NEAREST_DEG away
    la, lo = np.meshgrid(np.arange(26.0, 39.0, 1.0), np.arange(31.0, 42.0, 1.0), indexing="ij")
    with pytest.raises(GridError, match="nearest ICON cell centre"):
        IconBoxMean.build(la.reshape(-1), lo.reshape(-1))
    with pytest.raises(GridError, match="no ICON cell centre within"):
        IconBoxMean.build(np.array([0.0, 1.0]), np.array([0.0, 1.0]))


def test_nan_in_a_box_gives_nan_for_that_point_only():
    clat, clon = synthetic_icon()
    box = IconBoxMean.build(clat, clon)
    vals = np.ones(clat.size)
    vals[box.cells[0]] = np.nan
    out = box.apply(vals)
    assert np.isnan(out).sum() == 1 and np.isfinite(out[~np.isnan(out)]).all()


def test_grid_identity_checks():
    clat, clon = synthetic_icon(40000)
    box = IconBoxMean.build(clat, clon, "0123456789abcdef0123456789abcdef")
    box.check_message({"numberOfDataPoints": 40000, "uuidOfHGrid": "0123456789ABCDEF0123456789ABCDEF"})
    with pytest.raises(GridError, match="has 39999 data points"):
        box.check_message({"numberOfDataPoints": 39999, "uuidOfHGrid": "0123456789abcdef0123456789abcdef"})
    with pytest.raises(GridError, match="does not match"):
        box.check_message({"numberOfDataPoints": 40000, "uuidOfHGrid": "ffffffffffffffffffffffffffffffff"})
    with pytest.raises(GridError, match="present on only one"):
        box.check_message({"numberOfDataPoints": 40000, "uuidOfHGrid": "00000000000000000000000000000000"})
    with pytest.raises(GridError, match="values for a grid of 40000 cells"):
        box.apply(np.zeros(5))
    # neither side states a uuid: allowed, the point count still has to match
    IconBoxMean.build(clat, clon, None).check_message({"numberOfDataPoints": 40000, "uuidOfHGrid": None})


def test_coordinates_in_radians_or_degrees_and_nothing_else():
    assert np.allclose(coords_to_degrees(np.array([0.5]), "rad", "CLAT"), np.degrees(0.5))
    assert np.allclose(coords_to_degrees(np.array([35.0]), "degrees", "CLON"), 35.0)
    assert np.allclose(coords_to_degrees(np.array([-89.9]), "Degree N", "CLAT"), -89.9) and np.allclose(coords_to_degrees(np.array([-180.0]), "Degree E", "CLON"), -180.0)  # DWD's own spelling
    with pytest.raises(GridError, match="expected degrees or radians"):
        coords_to_degrees(np.array([1.0]), "m", "CLAT")
    with pytest.raises(GridError, match="outside the possible range"):
        coords_to_degrees(np.array([95.0]), "degrees", "CLAT")
    with pytest.raises(GridError, match="outside the possible range"):
        coords_to_degrees(np.array([np.nan]), "degrees", "CLON")
