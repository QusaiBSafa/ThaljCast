# Ingest pipeline

Fetches ECMWF IFS 0.25 and GFS 0.25 precipitation, snowfall and freezing level from the Open-Meteo Single Runs API, packs them into TCF files (`src/lib/tcf.ts`) and publishes them to Vercel Blob with `manifest/latest.json`. Design: `docs/architecture.md` sections 2 and 3.

## Run locally

```
npm run ingest -- --dry-run                    # both models, writes to ./.ingest-out
npm run ingest -- --dry-run --model gfs --force --max-points 20 --out /tmp/out
npm test                                       # unit tests, no network needed
```

`--dry-run` never talks to Blob or the site. It writes the same paths (`runs/...`, `manifest/latest.json`) under the output directory and reads the previous manifest from there, so repeat runs behave like production; add `--force` to rebuild the same run.

## Environment

| Variable | Used for |
|---|---|
| `BLOB_READ_WRITE_TOKEN` (secret) | Blob uploads and deletes (read by `@vercel/blob`) |
| `MANIFEST_URL` | Public URL of `manifest/latest.json`; 404 means nothing published yet |
| `SITE_URL`, `REVALIDATE_SECRET` (secret) | `POST $SITE_URL/api/revalidate` after publishing; failure is only a warning |
| `BLOB_PREFIX` | Folder inside the Blob store for run files and the manifest, e.g. `preview/grib/`. Empty (default) = today's production paths. **Required for a real `--source grib` run.** With a prefix, `MANIFEST_URL` must end in `/<prefix>manifest/latest.json` and only files below `<prefix>runs/` can be deleted |
| `OPENMETEO_MODEL_ECMWF`, `OPENMETEO_MODEL_GFS` | Optional override of the Open-Meteo `models` id (defaults `ecmwf_ifs025`, `gfs013`; `gfs025` has no precipitation or snowfall) |

Dry runs need none of these.

## Flags

| Flag | Meaning |
|---|---|
| `--dry-run` | No Blob, no revalidation; print what would be uploaded |
| `--out <dir>` | Dry-run output directory (default `./.ingest-out`) |
| `--model ecmwf\|gfs` | One model only (default both) |
| `--force` | Ignore the "newer than published" and "available for 10 minutes" checks (runs with init hour other than 00 or 12 are still skipped) |
| `--fixture <dir>` | Read recorded API JSON instead of the network: `<model>-meta.json` and `<model>-<chunk>-<batch>.json` (e.g. `gfs-d01-07-0.json`). Needs `--dry-run` |
| `--source openmeteo\|grib` | Where the numbers come from (default `openmeteo`, production). `grib` reads files written by `scripts/grib/fetch.py` and needs `--grib-dir` |
| `--grib-dir <dir>` | Directory with `<model>/<YYYYMMDDHH>/meta.json` + `fields.f32` (see below) |
| `--max-points <n>` | Fetch only the first n grid points per chunk (smoke test, partial files). Needs `--dry-run` |

Exit code is 0 when everything worked or there was nothing new, 1 on any failure. A failure never touches Blob.

## Direct GRIB source (preview branch, Stage 1)

`--source grib` replaces the Open-Meteo API with NOAA GFS 0.25° and ECMWF IFS 0.25° open data. Plan and evidence: `docs/direct-pipeline-plan.md`. Two steps:

```
pip install -r scripts/grib/requirements.txt          # Python 3.12; eccodes, numpy, requests, ecmwf-opendata
python scripts/grib/fetch.py --probe --out /tmp/grib   # look at the real files first; writes no run files
python scripts/grib/fetch.py --out /tmp/grib           # newest complete run of both models
BLOB_PREFIX=preview/grib/ MANIFEST_URL=<preview store>/preview/grib/manifest/latest.json \
  npm run ingest -- --source grib --grib-dir /tmp/grib
```

Offline check with synthetic data (no network, no Blob):

```
npx tsx scripts/ingest/gribFixture.ts /tmp/grib-fixture            # writes meta.json + fields.f32 for both models
npm run ingest -- --dry-run --source grib --grib-dir /tmp/grib-fixture --out /tmp/out
python -m pytest scripts/grib                                       # fetcher tests, no network
```

What the TS side does with the files (`gribSource.ts`): de-accumulates `precip_acc` and `snow_acc` between native hours and spreads each interval evenly over its hours (so the existing 3 h / 6 h bucket sums stay exact; ECMWF's 6 h amounts at 144-168 h are split 50/50), converts snow from mm water equivalent to cm (x0.7), and derives `frzlvl` with `freezingLevel()` from the 1000/925/850/700 hPa fields (ECMWF 147/153/159/165 h interpolated linearly). It refuses incomplete runs, wrong units and any grid other than the 0.25° TCF grid. Manifest entries get `source: "grib"` and labels "ECMWF IFS 0.25°" / "GFS 0.25°"; the manifest's `attribution` is the union over the models' sources, per model for GRIB (`ecmwf`, `noaa`, `dwd`, `eccc`; `["ecmwf","noaa"]` when those two are GRIB, the old `["open-meteo","ecmwf","noaa"]` otherwise). A model with no run in `--grib-dir` (for example `--skip-if-not-newer` in fetch.py) is "nothing to do", exit 0.

**ICON and GEM (Stage 2, `docs/direct-pipeline-stage2-icon-gem.md`).** `fetch.py --model gem` / `--model icon` (opt-in; the default stays gfs + ecmwf) write the same run directories; with `--source grib` and no `--model`, `npm run ingest` tries all four, and a model without a run directory is "nothing to do". Per-model hours and chunks: GEM 3-hourly to 240 h (`d01-07` + `d08-10`, 6 h, 0.5°), ICON 3-hourly to 180 h (`d01-07` + `d08`). A run whose `meta.json` says `layers: ["rain"]` (no native snowfall field) has no `snow_acc`, its chunks have no `snow` variable and its manifest entry gets `layers: ["rain"]`; the UI then hides it from the snow layer. Exit codes of `npm run ingest` and of `fetch.py`: 0 ok, 1 gfs or ecmwf failed, 3 only icon or gem failed (everything else was published, so the workflow warns but does not fail). Four-model dry run: `npx tsx scripts/ingest/gribFixture.ts /tmp/fx --all --rain-only gem && npm run ingest -- --dry-run --source grib --grib-dir /tmp/fx --out /tmp/out`. Production (`--source openmeteo`, ecmwf + gfs only) is unchanged; `--model icon|gem` is refused without `--source grib`.

Isolation guards (`docs/direct-pipeline-plan.md` 7.3): a real (non-dry) `--source grib` run is refused without a non-empty `BLOB_PREFIX`; `MANIFEST_URL` must match the prefix; deletes outside `<prefix>runs/` (or on another host) throw before anything is deleted. A dry run needs no prefix because it only writes under `--out`.

## Comparing two runs

`npm run compare -- --a <production manifest or dir> --b <preview manifest or dir> --model ecmwf` prints markdown tables of the differences at fixed places (Hebron, Jerusalem, Amman, Beirut, Damascus, Mount Hermon and more) and over the whole grid; exit 1 if the headers differ. See `compare.ts`.

## Notes

- Request budget: 500 weighted calls per minute (documented limit 600). Weight formula is in `pacing.ts`. ECMWF requests also ask for 4 pressure levels (11 variables), so its weight is 1.1 per point; the freezing level is derived from them only where `freezing_level_height` is null.
- Several API details could not be checked against the live API; they are marked UNVERIFIED in `openmeteo.ts`.

## First-time setup (done for the Vercel side)

- Blob store `thaljcast-forecast` (public, fra1) is connected to the Vercel project.
- Vercel env `MANIFEST_URL` = `https://<store-id-lowercase>.public.blob.vercel-storage.com/manifest/latest.json`.
  Until the first ingest publishes that file (HTTP 404), the site serves the demo data.
- GitHub (Settings -> Secrets and variables -> Actions) still needs: secret `BLOB_READ_WRITE_TOKEN`
  (copy it from Vercel -> Storage -> thaljcast-forecast, or Project Settings -> Environment Variables)
  and variable `MANIFEST_URL` (same value as in Vercel). `SITE_URL` and `REVALIDATE_SECRET` are optional:
  without them the site picks up new data within 10 minutes through its cache lifetime.
- Run the "ingest" workflow once with "Run workflow" and check the log.
