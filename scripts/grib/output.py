"""Write one run in the intermediate format read by scripts/ingest/gribSource.ts.

<out>/<model>/<YYYYMMDDHH>/meta.json   description, see below
<out>/<model>/<YYYYMMDDHH>/fields.f32  little-endian float32 arrays, each NY*NX values (row 0 = north edge,
                                       west to east), NaN = missing, concatenated in meta order

meta.json: {format:1, model, run:"2026-12-08T00:00Z", availableAt, fetchedAt, source, layers:["snow","rain"], grid:{lat0,lon0,dlat,dlon,ny,nx},
  vars:{ "<name>":{unit, hours:[native forecast hours]} }, offsets:{ "<name>/<hour>": byte offset in fields.f32 },
  notes, decoded, stats, log}
Variables: precip_acc, snow_acc (mm of water, accumulated from run start; snow_acc is absent when `layers` has no "snow"), t<hPa> (degC), gh<hPa> (m), hgt0c (GFS only,
for comparison). The directory is written under a temporary name and renamed when complete, so a reader never sees
a half-written run.
"""

from __future__ import annotations

import json
import os
import shutil
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

from crop import GRID_META, NX, NY
from engine import RunData

FORMAT = 1


def fmt_run(d: datetime) -> str:
    return d.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%MZ")


def write_run(out: Path, data: RunData, now: datetime | None = None) -> Path:
    key = data.run.strftime("%Y%m%d%H")
    final = out / data.model / key
    tmp = out / data.model / f".{key}.partial"
    if tmp.exists():
        shutil.rmtree(tmp)
    tmp.mkdir(parents=True)

    offsets: dict[str, int] = {}
    pos = 0
    with open(tmp / "fields.f32", "wb") as f:
        for name, var in data.vars.items():
            if var.data.shape != (len(var.hours), NY, NX):
                raise ValueError(f"{name}: shape {var.data.shape} does not match hours and grid")
            for i, h in enumerate(var.hours):
                buf = np.ascontiguousarray(var.data[i], dtype="<f4").tobytes()
                offsets[f"{name}/{h}"] = pos
                f.write(buf)
                pos += len(buf)
    meta = {
        "format": FORMAT,
        "model": data.model,
        "run": fmt_run(data.run),
        "availableAt": fmt_run(data.available_at),
        "fetchedAt": (now or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": data.source,
        "layers": data.layers,
        "grid": GRID_META,
        "vars": {n: {"unit": v.unit, "hours": v.hours} for n, v in data.vars.items()},
        "offsets": offsets,
        "notes": data.notes,
        "decoded": data.decoded,
        "stats": data.stats,
        "log": data.log,
    }
    # meta.json last: its presence marks a complete run
    (tmp / "meta.json").write_text(json.dumps(meta, indent=1) + "\n", encoding="utf-8")
    if final.exists():
        shutil.rmtree(final)
    os.replace(tmp, final)
    return final
