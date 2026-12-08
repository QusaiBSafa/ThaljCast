"""Decoding with ecCodes on SYNTHETIC messages (synthetic.py), not on real NOAA/ECMWF files."""

import numpy as np
import pytest

pytest.importorskip("eccodes")

from crop import NX, NY  # noqa: E402
from decode import DecodeError, check_envelope, decode  # noqa: E402
from engine import DataError, expect  # noqa: E402
from errors import PipelineError  # noqa: E402
from synthetic import REGION, grid_field, make_message  # noqa: E402


def test_decode_crops_to_the_domain_with_row_0_at_the_north_edge():
    # value = latitude*1000 + longitude, on the regional grid 40N..25N, 30E..45E
    msg = make_message(short_name="t", levtype="pl", level=850, end=24, values=grid_field(lambda la, lo: la * 1000 + lo))
    d = decode(msg)
    assert d.values.shape == (NY, NX)
    assert d.values[0, 0] == pytest.approx(37.0 * 1000 + 32.5, rel=1e-5)
    assert d.values[-1, -1] == pytest.approx(27.5 * 1000 + 40.0, rel=1e-5)
    assert d.keys["units"] == "K" and d.keys["typeOfLevel"] == "isobaricInhPa" and d.keys["level"] == 850
    assert d.nan_count == 0


def test_decode_south_up_grid_gives_the_same_crop():
    base = decode(make_message(short_name="t", values=grid_field(lambda la, lo: la * 100 + lo)))
    g = dict(REGION, lat_first=25.0)  # same region stored south -> north
    lats = 25.0 + np.arange(61) * 0.25
    lons = 30.0 + np.arange(61) * 0.25
    south_up = decode(make_message(short_name="t", values=lats[:, None] * 100 + lons[None, :], grid=g, j_pos=True))
    assert np.allclose(south_up.values, base.values, rtol=1e-5)


def test_global_025_grid_with_gfs_style_longitudes():
    g = dict(ni=1440, nj=721, lat_first=90.0, lon_first=0.0, di=0.25, dj=0.25)
    vals = (np.arange(721)[:, None] * 2000.0 + np.arange(1440)[None, :]).astype(np.float64)
    d = decode(make_message(short_name="t", values=vals, grid=g, bits=24))
    assert d.values[0, 0] == pytest.approx(212 * 2000 + 130, rel=1e-6)
    assert d.values[-1, -1] == pytest.approx(250 * 2000 + 160, rel=1e-6)


def test_missing_values_become_nan():
    miss = np.zeros((61, 61), dtype=bool)
    miss[10:20, :] = True  # source rows 10..19 = latitudes 37.5 .. 35.25; the domain starts at 37.0 (row 12)
    d = decode(make_message(short_name="t", values=grid_field(lambda la, lo: la * 0 + 5.0), missing_where=miss))
    assert np.isnan(d.values[0:8]).all() and not np.isnan(d.values[8:]).any()
    assert d.nan_count == 8 * NX


def test_accumulation_keys_and_hours():
    d = decode(make_message(param_id=228228, step_type="accum", start=0, end=9))
    assert d.keys["stepType"] == "accum" and d.start_hours == 0 and d.end_hours == 9
    assert d.keys["units"] == "kg m**-2"


def test_envelope_checks():
    msg = make_message(short_name="t")
    check_envelope(msg)
    with pytest.raises(DecodeError, match="GRIB"):
        check_envelope(b"<html>not found</html>" * 3)
    with pytest.raises(DecodeError, match="section 0 says"):
        check_envelope(msg[:-10] + msg[-4:])
    with pytest.raises(DecodeError, match="section 0 says"):
        check_envelope(msg + msg)  # two messages in one range
    with pytest.raises(DecodeError, match="7777"):
        check_envelope(msg[:-4] + b"XXXX")


def test_expect_reports_every_mismatch():
    d = decode(make_message(param_id=228, step_type="accum", start=0, end=6))
    expect(units={"m"}, step_type="accum", start_h=0, end_h=6, type_of_level="surface", short_name="tp")(d)
    with pytest.raises(DataError) as e:
        expect(units={"kg m**-2"}, step_type="instant", end_h=9)(d)
    text = str(e.value)
    assert "units 'm'" in text and "stepType 'accum'" in text and "endStep 6" in text
    assert isinstance(e.value, PipelineError)
