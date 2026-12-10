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
| `--max-points <n>` | Fetch only the first n grid points per chunk (smoke test, partial files). Needs `--dry-run` |

Exit code is 0 when everything worked or there was nothing new, 1 on any failure. A failure never touches Blob.

If the newest 00/12 run is not fetchable (empty data, or HTTP 400 "The requested model run is not available" from the Single Runs API), the job warns and tries the 00/12 run before it once. When that one is already published the result is "nothing new" (exit 0, previous run stays live); when it fails too, the job exits 1.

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
