"""Index parsing and selection. The texts below are SAMPLES written by hand from the line formats in
docs/direct-pipeline-plan.md section 2 (NCEP wgrib2 examples, the ecmwf-opendata client's index keys). They are
NOT recordings of real files; the offsets and lengths are invented. Real samples come from `fetch.py --probe`."""

import json

import pytest

from idx import (
    IdxFormatError,
    SelectionError,
    ecmwf_find,
    gfs_instant,
    gfs_run_total,
    parse_ecmwf_index,
    parse_gfs_idx,
    parse_timerange,
)

# SAMPLE: GFS f009 (hand-written). Two APCP records: the 6-hour bucket and the run total.
GFS_F009 = """\
1:0:d=2026120800:PRMSL:mean sea level:9 hour fcst:
2:1000:d=2026120800:APCP:surface:6-9 hour acc fcst:
3:2500:d=2026120800:APCP:surface:0-9 hour acc fcst:
4:4100:d=2026120800:CPOFP:surface:9 hour fcst:
5:5000:d=2026120800:CSNOW:surface:9 hour fcst:
6:5600:d=2026120800:CSNOW:surface:6-9 hour ave fcst:
7:6000:d=2026120800:TMP:850 mb:9 hour fcst:
8:7000:d=2026120800:HGT:850 mb:9 hour fcst:
9:8000:d=2026120800:HGT:0C isotherm:9 hour fcst:
10:9000:d=2026120800:HGT:highest tropospheric freezing level:9 hour fcst:
"""

# SAMPLE: GFS f024, run total written in days (the "0-D day acc fcst" wording the plan lists as ASSUMED)
GFS_F024 = """\
1:0:d=2026120800:APCP:surface:18-24 hour acc fcst:
2:900:d=2026120800:APCP:surface:0-1 day acc fcst:
3:2000:d=2026120800:CPOFP:surface:24 hour fcst:
"""

# SAMPLE: GFS f003, where both APCP records read 0-N (hours 1..6, plan section 2.1)
GFS_F003 = """\
1:0:d=2026120800:APCP:surface:0-3 hour acc fcst:
2:700:d=2026120800:APCP:surface:0-3 hour acc fcst:
3:1500:d=2026120800:CPOFP:surface:3 hour fcst:
"""

# SAMPLE: ECMWF .index (hand-written JSON lines with the documented _offset/_length and the client's keys)
ECMWF_6H = "\n".join(
    json.dumps(o)
    for o in [
        {"domain": "g", "date": "20261208", "time": "0000", "expver": "0001", "class": "od", "type": "fc", "stream": "oper", "step": "6", "levtype": "sfc", "param": "tp", "_offset": 0, "_length": 410},
        {"domain": "g", "date": "20261208", "time": "0000", "expver": "0001", "class": "od", "type": "fc", "stream": "oper", "step": "6", "levtype": "sfc", "param": "sf", "_offset": 410, "_length": 330},
        {"domain": "g", "date": "20261208", "time": "0000", "expver": "0001", "class": "od", "type": "fc", "stream": "oper", "step": "6", "levtype": "pl", "levelist": "850", "param": "t", "_offset": 740, "_length": 500},
        {"domain": "g", "date": "20261208", "time": "0000", "expver": "0001", "class": "od", "type": "fc", "stream": "oper", "step": "6", "levtype": "pl", "levelist": "850", "param": "gh", "_offset": 1240, "_length": 520},
        {"domain": "g", "date": "20261208", "time": "0000", "expver": "0001", "class": "od", "type": "fc", "stream": "oper", "step": "6", "levtype": "pl", "levelist": "700", "param": "t", "_offset": 1760, "_length": 500},
    ]
)


def test_parse_gfs_idx_offsets_and_lengths():
    e = parse_gfs_idx(GFS_F009)
    assert len(e) == 10
    assert (e[1].var, e[1].level, e[1].timerange, e[1].offset, e[1].length) == ("APCP", "surface", "6-9 hour acc fcst", 1000, 1500)
    assert e[-1].length is None  # last message runs to the end of the file
    assert e[0].date == "2026120800"


def test_parse_gfs_idx_rejects_garbage_and_non_increasing_offsets():
    with pytest.raises(IdxFormatError):
        parse_gfs_idx("hello world\n")
    with pytest.raises(IdxFormatError):
        parse_gfs_idx("")
    with pytest.raises(IdxFormatError, match="not increasing"):
        parse_gfs_idx("1:100:d=2026120800:APCP:surface:0-3 hour acc fcst:\n2:100:d=2026120800:CPOFP:surface:3 hour fcst:\n")


def test_parse_timerange_forms():
    assert parse_timerange("anl").kind == "anl"
    t = parse_timerange("9 hour fcst")
    assert (t.kind, t.end_h) == ("instant", 9.0)
    t = parse_timerange("0-9 hour acc fcst")
    assert (t.kind, t.start_h, t.end_h, t.stat) == ("interval", 0.0, 9.0, "acc")
    t = parse_timerange("0-2 day acc fcst")
    assert (t.start_h, t.end_h) == (0.0, 48.0)
    assert parse_timerange("6-9 hour ave fcst").stat == "ave"
    assert parse_timerange("something odd").kind == "other"


def test_run_total_apcp_is_the_record_starting_at_zero():
    e = parse_gfs_idx(GFS_F009)
    (sel,) = gfs_run_total(e, "APCP", "surface", 9)
    assert sel.timerange == "0-9 hour acc fcst" and sel.offset == 2500


def test_run_total_apcp_in_day_wording():
    (sel,) = gfs_run_total(parse_gfs_idx(GFS_F024), "APCP", "surface", 24)
    assert sel.timerange == "0-1 day acc fcst"


def test_run_total_apcp_may_match_two_identical_labelled_records():
    assert len(gfs_run_total(parse_gfs_idx(GFS_F003), "APCP", "surface", 3)) == 2


def test_missing_run_total_lists_what_is_there():
    e = parse_gfs_idx(GFS_F009)
    with pytest.raises(SelectionError, match=r"no APCP:surface run-total.*6-9 hour acc"):
        gfs_run_total(e[:2], "APCP", "surface", 9)  # only the bucket record
    with pytest.raises(SelectionError, match="no APCP lines at all"):
        gfs_run_total(e[3:], "APCP", "surface", 9)


def test_instant_selection_is_exact():
    e = parse_gfs_idx(GFS_F009)
    assert gfs_instant(e, "CPOFP", "surface", 9).offset == 4100
    assert gfs_instant(e, "TMP", "850 mb", 9).offset == 6000
    assert gfs_instant(e, "HGT", "0C isotherm", 9).offset == 8000
    with pytest.raises(SelectionError):
        gfs_instant(e, "CPOFP", "surface", 12)  # wrong hour
    with pytest.raises(SelectionError):
        gfs_instant(e, "TMP", "925 mb", 9)  # level not present


def test_parse_ecmwf_index_and_select():
    e = parse_ecmwf_index(ECMWF_6H)
    assert len(e) == 5
    tp = ecmwf_find(e, "tp", "sfc", 6)
    assert (tp.offset, tp.length) == (0, 410)
    assert ecmwf_find(e, "t", "pl", 6, 850).offset == 740
    assert ecmwf_find(e, "t", "pl", 6, 700).offset == 1760


def test_ecmwf_selection_errors():
    e = parse_ecmwf_index(ECMWF_6H)
    with pytest.raises(SelectionError, match="found 0"):
        ecmwf_find(e, "t", "pl", 6, 925)
    with pytest.raises(SelectionError, match="no lines for param"):
        ecmwf_find(e, "ptype", "sfc", 6)
    with pytest.raises(SelectionError):
        ecmwf_find(e, "tp", "sfc", 9)  # wrong step
    with pytest.raises(SelectionError, match="found 2"):
        ecmwf_find(e + e[:1], "tp", "sfc", 6)  # ambiguous


def test_ecmwf_index_rejects_bad_lines():
    with pytest.raises(IdxFormatError):
        parse_ecmwf_index("not json\n")
    with pytest.raises(IdxFormatError, match="_offset"):
        parse_ecmwf_index(json.dumps({"param": "tp", "levtype": "sfc", "step": "6"}) + "\n")
    with pytest.raises(IdxFormatError, match="key 'param'"):
        parse_ecmwf_index(json.dumps({"levtype": "sfc", "step": "6", "_offset": 0, "_length": 5}) + "\n")
