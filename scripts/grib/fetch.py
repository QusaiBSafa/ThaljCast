#!/usr/bin/env python3
"""Download GFS / ECMWF GRIB messages, decode them with ecCodes and write the intermediate files read by
`npm run ingest -- --source grib` (format: output.py).

  python scripts/grib/fetch.py --out DIR                       # both models, newest complete run
  python scripts/grib/fetch.py --out DIR --model gfs --run 2026120800
  python scripts/grib/fetch.py --out DIR --probe               # look, do not write run files
  python scripts/grib/fetch.py --out DIR --skip-if-not-newer 2026-12-08T00:00Z      # all models
  python scripts/grib/fetch.py --out DIR --skip-if-not-newer gfs=2026-12-08T00:00Z   # one model

Exit code: 0 on success or "nothing to do", 1 if any model failed (nothing is written for it), 2 on bad usage.
It fails closed: a missing field, wrong units, a non-monotonic accumulation or a grid it cannot crop exactly is an
error, never a guess. This program never writes to Vercel Blob.
"""

from __future__ import annotations

import argparse
import logging
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import ecmwf_open
import gfs
import probe as probe_mod
from engine import DataError, HttpLike
from errors import PipelineError
from net import Http
from output import fmt_run, write_run

MODELS = ["gfs", "ecmwf"]
LOG = logging.getLogger("fetch")


def parse_run(text: str) -> datetime:
    try:
        run = datetime.strptime(text, "%Y%m%d%H").replace(tzinfo=timezone.utc)
    except ValueError:
        raise argparse.ArgumentTypeError(f"--run must be YYYYMMDDHH, got {text!r}") from None
    if run.hour not in (0, 12):
        raise argparse.ArgumentTypeError("only 00 and 12 UTC runs are used")
    return run


def parse_iso(text: str) -> datetime:
    try:
        d = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        raise argparse.ArgumentTypeError(f"not an ISO time: {text!r}") from None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def parse_skip(values: list[str]) -> dict[str, datetime]:
    """'ISO' applies to every model, 'gfs=ISO' to one."""
    out: dict[str, datetime] = {}
    for v in values:
        model, _, iso = v.rpartition("=") if "=" in v else ("", "", v)
        if model and model not in MODELS:
            raise argparse.ArgumentTypeError(f"--skip-if-not-newer: unknown model {model!r}")
        for m in [model] if model else MODELS:
            out[m] = parse_iso(iso)
    return out


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--model", action="append", choices=MODELS, help="repeatable; default both")
    p.add_argument("--run", type=parse_run, help="YYYYMMDDHH (00 or 12); default: the newest complete run")
    p.add_argument("--skip-if-not-newer", action="append", default=[], metavar="[MODEL=]ISO", help="exit 0 without downloading when the newest complete run is not newer than this")
    p.add_argument("--out", required=True, type=Path)
    p.add_argument("--probe", action="store_true", help="report what the files contain; write no run files")
    p.add_argument("--workers", type=int, default=12)
    return p


def fetch_model(model: str, http: HttpLike, now: datetime, only: datetime | None, skip: datetime | None, out: Path, workers: int, roots=None) -> str:
    """Returns "written" or "skipped". Raises on failure."""
    t0 = time.time()
    if model == "gfs":
        found = gfs.find_complete_run(http, now, only)
        if not found:
            raise DataError("no complete GFS run found (newest candidates checked via the f360 .idx)")
        run, available = found
    else:
        roots = roots if roots is not None else ecmwf_open.default_roots()
        found_e = ecmwf_open.find_complete_run(http, roots, now, only)
        if not found_e:
            raise DataError(f"no complete ECMWF run found on {[n for n, _ in roots]}")
        run, root_name, root, available = found_e
    if skip is not None and run <= skip:
        print(f"{model}: nothing to do, run {fmt_run(run)} is not newer than {fmt_run(skip)}")
        return "skipped"
    print(f"{model}: fetching run {fmt_run(run)} (available {fmt_run(available)})")
    if model == "gfs":
        data = gfs.fetch_run(http, run, available, workers)
    else:
        # The same run on the other server is a valid second source if one server keeps failing (HTTP 5xx on one file).
        candidates = ecmwf_open.roots_with_run(http, roots, run, now) or [(root_name, root, available)]
        data = None
        for i, (name, url, avail) in enumerate(candidates):
            try:
                data = ecmwf_open.fetch_run(http, name, url, run, avail, workers)
                break
            except PipelineError as err:
                if not ecmwf_open.is_fetch_failure(err) or i == len(candidates) - 1:
                    raise
                print(f"ecmwf: reading {name} failed ({err}); trying {candidates[i + 1][0]}")
    stats = getattr(http, "stats", None)
    data.stats = {
        "seconds": round(time.time() - t0, 1),
        "requests": getattr(stats, "requests", None),
        "bytes": getattr(stats, "bytes", None),
        "retries": getattr(stats, "retries", None),
    }
    final = write_run(out, data)
    print(f"{model}: wrote {final} in {data.stats['seconds']} s ({(data.stats['bytes'] or 0) / 1e6:.1f} MB downloaded so far)")
    return "written"


def main(argv: list[str] | None = None, http: HttpLike | None = None, now: datetime | None = None, roots=None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s: %(message)s", stream=sys.stdout)
    try:
        args = build_parser().parse_args(argv)
        skip = parse_skip(args.skip_if_not_newer)
    except argparse.ArgumentTypeError as err:
        print(f"error: {err}", file=sys.stderr)
        return 2
    except SystemExit as err:  # argparse's own usage errors (exit code 2) and --help (0)
        return int(err.code or 0)
    models = args.model or MODELS
    http = http or Http()
    now = now or datetime.now(timezone.utc)
    args.out.mkdir(parents=True, exist_ok=True)

    failures = 0
    if args.probe:
        reports: dict[str, probe_mod.Report] = {}
        for model in models:
            try:
                if model == "gfs":
                    reports[model] = probe_mod.probe_gfs(http, now, args.run, args.out, args.workers)
                else:
                    reports[model] = probe_mod.probe_ecmwf(http, roots if roots is not None else ecmwf_open.default_roots(), now, args.run, args.out, args.workers)
            except PipelineError as err:
                rep = probe_mod.Report()
                rep.problem(f"{model}: {err}")
                reports[model] = rep
        probe_mod.save_report(args.out, reports)
        failures = sum(not r.ok for r in reports.values())
        summary = ", ".join(m + "=" + ("ok" if r.ok else "PROBLEMS") for m, r in reports.items())
        print(f"probe finished: {summary}")
        return 1 if failures else 0

    for model in models:
        try:
            fetch_model(model, http, now, args.run, skip.get(model), args.out, args.workers, roots)
        except PipelineError as err:
            failures += 1
            print(f"{model}: failed, nothing written ({err})", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
