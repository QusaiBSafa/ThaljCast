import numpy as np
import pytest

from crop import NX, NY, GridError, GridInfo, crop_indices, crop_values, grid_from_keys


def keys(**kw):
    base = dict(
        gridType="regular_ll", Ni=1440, Nj=721, latitudeOfFirstGridPointInDegrees=90.0, longitudeOfFirstGridPointInDegrees=0.0,
        latitudeOfLastGridPointInDegrees=-90.0, longitudeOfLastGridPointInDegrees=359.75, iDirectionIncrementInDegrees=0.25,
        jDirectionIncrementInDegrees=0.25, jScansPositively=0, iScansNegatively=0, jPointsAreConsecutive=0, alternativeRowScanning=0,
    )
    base.update(kw)
    return base


def test_domain_shape():
    assert (NY, NX) == (39, 31)


def test_global_grid_0_to_360_gfs_style():
    g = grid_from_keys(keys())
    rows, cols = crop_indices(g)
    assert rows[0] == 212 and rows[-1] == 250  # (90-37)/0.25 = 212 ; (90-27.5)/0.25 = 250
    assert cols[0] == 130 and cols[-1] == 160  # 32.5/0.25 = 130 ; 40/0.25 = 160
    assert np.all(np.diff(rows) == 1) and np.all(np.diff(cols) == 1)


def test_global_grid_minus180_to_180_ecmwf_style():
    g = grid_from_keys(keys(longitudeOfFirstGridPointInDegrees=-180.0, longitudeOfLastGridPointInDegrees=179.75))
    _, cols = crop_indices(g)
    assert cols[0] == (32.5 + 180) / 0.25 and cols[-1] == (40 + 180) / 0.25


def test_south_to_north_scan():
    g = grid_from_keys(keys(latitudeOfFirstGridPointInDegrees=-90.0, latitudeOfLastGridPointInDegrees=90.0, jScansPositively=1))
    rows, _ = crop_indices(g)
    assert rows[0] == (37 + 90) / 0.25 and rows[1] == rows[0] - 1  # still north first in the output


def test_east_to_west_scan_and_longitude_wrap():
    g = grid_from_keys(keys(longitudeOfFirstGridPointInDegrees=359.75, longitudeOfLastGridPointInDegrees=0.0, iScansNegatively=1))
    _, cols = crop_indices(g)
    assert cols[0] == (359.75 - 32.5) / 0.25 and cols[1] == cols[0] - 1


def test_crop_values_picks_the_right_cells():
    g = grid_from_keys(keys())
    vals = (np.arange(721)[:, None] * 10000 + np.arange(1440)[None, :]).astype(np.float64).reshape(-1)
    out = crop_values(vals, g)
    assert out.shape == (NY, NX) and out.dtype == np.float32
    assert out[0, 0] == 212 * 10000 + 130  # lat 37.0, lon 32.5
    assert out[-1, -1] == 250 * 10000 + 160  # lat 27.5, lon 40.0


def test_rejects_other_grids():
    with pytest.raises(GridError, match="regular_ll"):
        grid_from_keys(keys(gridType="reduced_gg"))
    with pytest.raises(GridError, match="spacing"):
        crop_indices(grid_from_keys(keys(Ni=720, Nj=361, iDirectionIncrementInDegrees=0.5, jDirectionIncrementInDegrees=0.5, longitudeOfLastGridPointInDegrees=359.5)))
    with pytest.raises(GridError, match="not on a grid point"):
        crop_indices(grid_from_keys(keys(longitudeOfFirstGridPointInDegrees=0.1, longitudeOfLastGridPointInDegrees=359.85)))
    with pytest.raises(GridError, match="does not cover"):
        crop_indices(GridInfo(ni=40, nj=40, lat_first=40, lon_first=30, di=0.25, dj=0.25, j_scans_positively=False, i_scans_negatively=False))
    with pytest.raises(GridError, match="disagrees"):
        grid_from_keys(keys(latitudeOfLastGridPointInDegrees=-89.0))
    with pytest.raises(GridError, match="jPointsAreConsecutive"):
        grid_from_keys(keys(jPointsAreConsecutive=1))


def test_wrong_value_count():
    with pytest.raises(GridError, match="values for"):
        crop_values(np.zeros(10), grid_from_keys(keys()))
