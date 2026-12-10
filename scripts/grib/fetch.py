#!/usr/bin/env python3
"""Download GFS / ECMWF GRIB messages, decode them with ecCodes and write the intermediate files read by
`npm run ingest -- --source grib` (format: output.py).

  python scripts/grib/fetch.py --out DIR                       # both models, newest complete run
  python scripts/grib/fetch.py --out DIR --model gfs --run 2026120800
  python scripts/grib/fetch.py --out DIR --probe               # look, do not write run files
  python scripts/grib/fetch.py --out DIR --skip-if-not-newer 2026-12-08T00:00Z      # all models
  python scripts/grib/fetch.py --out DIR --skip-if-not-newer gfs=2026-12-08T00:00Z   # one model

GEM and ICON (Stage 2) are optional and opt-in: `--model gem --model icon`. The default stays gfs + ecmwf.

Exit code: 0 on success or "nothing to do"; 1 if gfs or ecmwf failed (nothing is written for that model); 2 on bad usage;
3 if ONLY gem/icon failed (everything else succeeded or was skipped: the caller publishes what exists and reports the
failed optional models). Every model is attempted whatever happens to the others, required models first. A summary of
the models' outcomes is printed and written to <out>/fetch-status.json.
It fails closed: a missing field, wrong units, a non-monotonic accumulation or a grid it cannot crop exactly is an
error, never a guess. This program never writes to Vercel Blob.
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import ecmwf_open
import gem
import gfs
import icon
import probe as probe_mod
import probe_nwp
from engine import DataError, HttpLike
from errors import PipelineError
from net import Http
from output import fmt_run, write_run

MODELS = ["gfs", "ecmwf", "gem", "icon"]
DEFAULT_MODELS = ["gfs", "ecmwf"]  # what runs without --model: Stage 1, unchanged
REQUIRED = ("gfs", "ecmwf")  # a failure here is exit 1; gem and icon are optional (exit 3)
EXIT_OPTIONAL_FAILED = 3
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
    p.add_argument("--model", action="append", choices=MODELS, help="repeatable; default gfs and ecmwf (gem and icon are opt-in)")
    p.add_argument("--run", type=parse_run, help="YYYYMMDDHH (00 or 12); default: the newest complete run")
    p.add_argument("--skip-if-not-newer", action="append", default=[], metavar="[MODEL=]ISO", help="exit 0 without downloading when the newest complete run is not newer than this")
    p.add_argument("--out", required=True, type=Path)
    p.add_argument("--probe", action="store_true", help="report what the files contain; write no run files")
    p.add_argument("--workers", type=int, default=12)
    return p


def finish(model: str, data, http, t0: float, out: Path) -> str:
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


def fetch_optional(model: str, http: HttpLike, now: datetime, only: datetime | None, skip: datetime | None, out: Path, workers: int) -> str:
    """GEM and ICON: find the run from the listings, fetch, write. Raises PipelineError on failure."""
    t0 = time.time()
    if model == "gem":
        found = gem.find_complete_run(http, now, only)
        if not found:
            raise DataError("no complete GEM run found (listings of the last-hour directory, tried dd.weather.gc.ca and the HPFX mirror)")
        run, available = found.run, found.available_at
    else:
        found = icon.find_complete_run(http, now, only)
        if not found:
            raise DataError("no complete ICON run found (listings of the parameter directories did not contain every needed hour and level)")
        run, available = found.run, found.available_at
    if skip is not None and run <= skip:
        print(f"{model}: nothing to do, run {fmt_run(run)} is not newer than {fmt_run(skip)}")
        return "skipped"
    print(f"{model}: fetching run {fmt_run(run)} (available {fmt_run(available)})")
    if model == "icon":
        return finish(model, icon.fetch_run(http, found, workers), http, t0, out)
    try:
        data = gem.fetch_run(http, found, workers)
    except PipelineError as err:
        # the same run on the HPFX mirror is a valid second source if the main server keeps failing
        if not ecmwf_open.is_fetch_failure(err) or found.root_name.startswith("hpfx"):
            raise
        alt = gem.find_complete_run(http, now, run, bases=[("hpfx", gem.HPFX_BASE)])
        if not alt:
            raise
        print(f"gem: reading {found.root_name} failed ({err}); trying {alt.root_name}")
        data = gem.fetch_run(http, alt, workers)
    return finish(model, data, http, t0, out)


def fetch_model(model: str, http: HttpLike, now: datetime, only: datetime | None, skip: datetime | None, out: Path, workers: int, roots=None) -> str:
    """Returns "written" or "skipped". Raises on failure."""
    if model in ("gem", "icon"):
        return fetch_optional(model, http, now, only, skip, out, workers)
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
    return finish(model, data, http, t0, out)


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
    chosen = args.model or DEFAULT_MODELS
    models = [m for m in MODELS if m in chosen]  # fixed order: required models first, each once
    http = http or Http()
    now = now or datetime.now(timezone.utc)
    args.out.mkdir(parents=True, exist_ok=True)

    status: dict[str, dict] = {}
    if args.probe:
        reports: dict[str, probe_mod.Report] = {}
        for model in models:
            try:
                if model == "gfs":
                    reports[model] = probe_mod.probe_gfs(http, now, args.run, args.out, args.workers)
                elif model == "ecmwf":
                    reports[model] = probe_mod.probe_ecmwf(http, roots if roots is not None else ecmwf_open.default_roots(), now, args.run, args.out, args.workers)
                elif model == "gem":
                    reports[model] = probe_nwp.probe_gem(http, now, args.run, args.out, args.workers)
                else:
                    reports[model] = probe_nwp.probe_icon(http, now, args.run, args.out, args.workers)
            except PipelineError as err:
                rep = probe_mod.Report()
                rep.problem(f"{model}: {err}")
                reports[model] = rep
            except Exception as err:  # noqa: BLE001 - a bug in an optional model's probe must not hide the other reports
                if model in REQUIRED:
                    raise
                rep = probe_mod.Report()
                rep.problem(f"{model}: probe crashed with {type(err).__name__}: {err}")
                LOG.exception("%s probe crashed", model)
                reports[model] = rep
        probe_mod.save_report(args.out, reports)
        for m, r in reports.items():
            status[m] = {"status": "ok" if r.ok else "problems", "optional": m not in REQUIRED}
        summary = ", ".join(m + "=" + ("ok" if r.ok else "PROBLEMS") + ("" if m in REQUIRED else " (optional)") for m, r in reports.items())
        print(f"probe finished: {summary}")
        return exit_code(status, args.out, "probe")

    for model in models:
        optional = model not in REQUIRED
        try:
            result = fetch_model(model, http, now, args.run, skip.get(model), args.out, args.workers, roots)
            status[model] = {"status": result, "optional": optional}
        except PipelineError as err:
            status[model] = {"status": "failed", "optional": optional, "error": str(err)}
            print(f"{model}: failed, nothing written ({err})", file=sys.stderr)
        except Exception as err:  # noqa: BLE001 - only optional models are shielded from bugs; a bug in gfs/ecmwf still crashes
            if not optional:
                raise
            status[model] = {"status": "failed", "optional": True, "error": f"{type(err).__name__}: {err}"}
            LOG.exception("%s crashed", model)
            print(f"{model}: failed, nothing written ({type(err).__name__}: {err})", file=sys.stderr)
    return exit_code(status, args.out, "fetch")


def exit_code(status: dict[str, dict], out: Path, what: str) -> int:
    """1 if a required model failed, 3 if only optional ones did, else 0. Prints the table and writes fetch-status.json."""
    bad = {m for m, s in status.items() if s["status"] in ("failed", "problems")}
    code = 1 if any(m in REQUIRED for m in bad) else EXIT_OPTIONAL_FAILED if bad else 0
    print(f"{what} result (exit {code}): " + "; ".join(f"{m}={s['status']}{' (optional)' if s['optional'] else ''}" for m, s in status.items()))
    for m in sorted(bad):
        err = status[m].get("error")
        print(f"  FAILED {m}{' (optional, the others are unaffected)' if m not in REQUIRED else ''}{': ' + err if err else ''}")
    d = out / "probe" if what == "probe" else out
    d.mkdir(parents=True, exist_ok=True)
    # Merged with earlier calls into the same directory (the workflow runs the required and the optional models in
    # separate steps); "exit" is this call's.
    path = d / f"{what}-status.json"
    merged: dict[str, dict] = {}
    if path.exists():
        try:
            merged = dict(json.loads(path.read_text()).get("models", {}))
        except (ValueError, AttributeError):
            merged = {}
    merged.update(status)
    path.write_text(json.dumps({"exit": code, "models": merged}, indent=1) + "\n")
    return code


if __name__ == "__main__":
    sys.exit(main())
