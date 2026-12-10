"""engine.run_jobs with custom fetch/decode hooks (what GEM and ICON jobs use). SYNTHETIC; no ecCodes needed."""

import numpy as np
import pytest

from crop import NX, NY
from decode import Decoded
from engine import DataError, Job, expect, run_jobs
from synthetic import FakeHttp


def fake_decoded(value: float, units: str = "kg m**-2") -> Decoded:
    keys = {"units": units, "stepType": "accum", "stepUnits": 1, "startStep": 0, "endStep": 3}
    return Decoded(values=np.full((NY, NX), value, dtype=np.float32), keys=keys, grid=None, nbytes=1, grid_desc="synthetic")


def job(key, url, value, units="kg m**-2") -> Job:
    return Job(
        key, url, 0, None, expect(units={"kg m**-2"}, step_type="accum", start_h=0, end_h=3), f"line {key}",
        fetch=lambda http, url=url: http.get_file(url, 1000),
        decode=lambda buf, value=value, units=units: fake_decoded(value + len(buf), units),
    )


def test_custom_jobs_use_get_file_and_their_own_decoder_not_range_requests():
    http = FakeHttp(files={"https://x/a": b"12", "https://x/b": b"123"})
    out = run_jobs(http, [job(("a",), "https://x/a", 10.0), job(("b",), "https://x/b", 20.0)], workers=2)
    assert out[("a",)].values[0, 0] == 12.0 and out[("b",)].values[0, 0] == 23.0
    assert sorted(http.file_requests) == ["https://x/a", "https://x/b"] and http.range_requests == []


def test_a_failed_identity_check_names_the_file_and_stops_everything():
    http = FakeHttp(files={"https://x/a": b"1"})
    with pytest.raises(DataError, match=r"https://x/a \[line \('a',\)\].*units 'm'"):
        run_jobs(http, [job(("a",), "https://x/a", 1.0, units="m")], workers=1)


def test_a_missing_file_is_an_error():
    from net import NotFound

    with pytest.raises(NotFound):
        run_jobs(FakeHttp(), [job(("a",), "https://x/none", 1.0)], workers=1)
