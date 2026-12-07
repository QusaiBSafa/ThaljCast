# ThaljCast: architecture

The goal is a static-feeling, fast web app that reads small precomputed forecast grids. All heavy work happens in GitHub Actions. Vercel only serves the app and a cached manifest. The frontend never knows whether a grid came from Open-Meteo or from raw GRIB files.

## 1. Overview diagram

```mermaid
flowchart LR
  subgraph Sources["Data sources (free)"]
    OM["Open-Meteo API<br/>(Single Runs API)<br/>GFS 0.25 / ECMWF IFS 0.25"]
    EC["ECMWF open data<br/>GRIB2 0.1°/0.25°<br/>(phase 2)"]
    GFS["NOAA GFS on AWS<br/>GRIB2 0.25°<br/>(phase 2)"]
    MO["Open-Meteo points API<br/>(browser direct)"]
  end

  subgraph GHA["GitHub Actions (cron */30)"]
    P1["1. check: new run?<br/>(meta.json vs state)"]
    P2["2. fetch: batches of ≤250 pts,<br/>paced for 600/min"]
    P3["3. build: quantise -> TCF binary<br/>(days 1-7 @0.25°, 8-15 @0.5°)"]
    P4["4. upload: put() 2 files<br/>+ latest.json"]
    P5["5. revalidate: POST /api/revalidate"]
    P6["6. prune old runs: del()"]
    P1 --> P2 --> P3 --> P4 --> P5 --> P6
  end

  subgraph Blob["Vercel Blob (public store)"]
    B1["runs/ecmwf/2026120700/d01-07.tcf.gz"]
    B2["runs/ecmwf/2026120700/d08-15.tcf.gz"]
    B3["manifest/latest.json"]
  end

  subgraph Vercel["Vercel Hobby: Next.js"]
    N1["/ (static shell, RSC injects manifest)"]
    N2["/api/manifest (ISR, tag 'manifest')"]
    N3["/api/revalidate (secret)"]
  end

  subgraph Browser["Browser (MapLibre GL)"]
    U1["Basemap: OpenFreeMap vector tiles"]
    U2["Overlay: field textures -> bands"]
    U3["DEM 0.02° PNG (static asset)"]
    U4["Popup / area summary"]
  end

  OM --> P2
  EC -. phase 2 .-> P2
  GFS -. phase 2 .-> P2
  P4 --> B1 & B2 & B3
  P5 --> N3 --> N2
  N2 -- reads on revalidate --> B3
  N1 --> Browser
  B1 & B2 -- immutable, CDN cached --> U2
  U3 --> U2
  MO --> U4
```

The same flow as text, for readers without Mermaid:

```
[Open-Meteo / GRIB] --(GitHub Actions every 30 min: check -> fetch -> pack -> put -> revalidate)--> [Vercel Blob]
                                                                                                     |
[Browser] <-- HTML + manifest (Next.js ISR, revalidated by the action) <-- [Vercel Next.js] <---------+
[Browser] <-- run files (immutable, CDN) ----------------------------------------------- [Vercel Blob]
[Browser] <-- basemap tiles ------------------------------------------------------------ [OpenFreeMap]
[Browser] <-- point forecast for popup (direct) ---------------------------------------- [Open-Meteo]
```

## 2. Data pipeline (GitHub Actions)

### 2.1 Workflow
`.github/workflows/ingest.yml`
- `on: schedule: cron "7,37 * * * *"`. Off-the-hour minutes avoid GitHub's busiest moments. Also `workflow_dispatch` for manual runs.
- `concurrency: ingest` with `cancel-in-progress: false`, so two runs never overlap.
- One job, `ubuntu-latest`, Node 22, `timeout-minutes: 20`.
- Secrets: `BLOB_READ_WRITE_TOKEN` (Vercel Blob) and `REVALIDATE_SECRET`.
- State: the job reads the current `latest.json` from the public Blob URL. That is a simple op, and as a cache hit it is usually free, so the job needs no state of its own.

### 2.2 Step by step
1. **Check for a new run.** For each model (`gfs025`, `ecmwf_ifs025`), read Open-Meteo's model metadata (`last_run_initialisation_time`, `last_run_availability_time`, see investigation §2.3). Fetch only if:
   - the init time is newer than the run in `latest.json`, and
   - the init hour is in the allowed set (`00`, `12` in v1), and
   - availability time is more than 10 minutes ago, so every grid point is ingested.
   If nothing is new, exit (about 15 s).
2. **Fetch.** Call the Single Runs API with `&run=<init>` so all batches come from the same run.
   - Grid A: 0.25°, lat 27.5–37.0, lon 32.5–40.0, hours 0–168 (1,209 points).
   - Grid B: 0.5° over the same box, hours 168–360 (320 points).
   - Parameters: `hourly=precipitation,snowfall,freezing_level_height` (ECMWF: plus pressure-level temps and heights if freezing level is unavailable), `models=<model>`, `cell_selection=nearest`, `elevation=nan`, `timezone=GMT`, and `forecast_hours=<end of window>` (the Single Runs API rejects `start_hour`/`end_hour` with HTTP 400; hours before the window are fetched and ignored).
   - Batches of 250 points, with a 35 s pause between batches (≤ 500 calls/min). Retry on 429/5xx with exponential backoff (30 s, 60 s, 120 s). On final failure, abort without touching Blob, so the previous run stays live.
3. **Aggregate to native steps.** Sum hourly `precipitation` and `snowfall` into 3 h buckets (0–144 h) and 6 h buckets (144–360 h). Take `freezing_level_height` at the end of each bucket. ECMWF 0.25 natively has 3 h/6 h steps, so this undoes Open-Meteo's hourly interpolation. For GFS days 1–5 we also lose hourly detail, which is acceptable because 3 h is honest across both models.
4. **Pack to TCF** (format in §3). Validate: no NaNs, value ranges sane, step count as expected. Compute a summary ("max snow anywhere", "domain snow area") for the manifest.
5. **Upload.** `put()` with `addRandomSuffix: false` and `cacheControlMaxAge: 31536000` (immutable) for the two data files. Then `put('manifest/latest.json', { allowOverwrite: true, cacheControlMaxAge: 60 })`. That is 3 advanced ops per model run.
6. **Revalidate.** `POST https://<app>/api/revalidate` with the secret. Next.js calls `revalidateTag('manifest')`.
7. **Prune.** Keep the last 4 runs per model, listed in the manifest. `del()` older URLs (free).
8. **Heartbeat.** Once a month, commit `status/heartbeat.json` so GitHub does not disable the schedule (investigation §4.3).

### 2.3 Cost budget (v1)

| Item | Per run | Per day (4 runs) | Per month | Limit |
|---|---|---|---|---|
| Open-Meteo calls | ~1,630 | ~6,500 | — | 10,000/day |
| Blob advanced ops (put) | 3 | 12 | ~360 | 2,000/month |
| Blob storage | ~0.5 MB | — | ~4 MB live (4 runs × 2 models) | 1 GB |
| Actions minutes | ~6 min (fetch) / ~0.3 min (no-op poll) | ~25 + 46 | ~2,100 billed (rounded up) | free if public repo |

## 3. Storage layout and file format

### 3.1 Blob layout
```
manifest/latest.json
runs/{model}/{YYYYMMDDHH}/d01-07.tcf.gz      # 0.25° grid, steps 0..168 h by 3 h  (57 steps)
runs/{model}/{YYYYMMDDHH}/d08-15.tcf.gz      # 0.5° grid, steps 168..360 h by 6 h (33 steps)
```
`{model}` is one of `gfs`, `ecmwf` (later `aifs`, `ecmwf01`). Run folders are **immutable**: a run is never rewritten, only replaced by a newer folder.

### 3.2 `latest.json` (schema v1)
```json
{
  "schema": 1,
  "generatedAt": "2026-12-07T08:41:12Z",
  "domain": { "lat": [27.5, 37.0], "lon": [32.5, 40.0] },
  "models": {
    "ecmwf": {
      "label": "ECMWF IFS 0.25°",
      "source": "open-meteo",
      "run": "2026-12-07T00:00Z",
      "availableAt": "2026-12-07T08:05Z",
      "chunks": [
        { "url": "https://<store>.public.blob.vercel-storage.com/runs/ecmwf/2026120700/d01-07.tcf.gz",
          "fromHour": 0, "toHour": 168, "stepHours": 3, "grid": 0.25, "bytes": 148213 },
        { "url": ".../d08-15.tcf.gz", "fromHour": 168, "toHour": 360, "stepHours": 6, "grid": 0.5, "bytes": 21877 }
      ],
      "summary": { "maxSnowCm": 14.2, "maxRainMm": 61.0 },
      "previousRuns": ["2026-12-06T12:00Z", "2026-12-06T00:00Z"]
    },
    "gfs": { "...": "same shape" }
  },
  "attribution": ["open-meteo", "ecmwf", "noaa"]
}
```

### 3.3 TCF ("ThaljCast Field") binary, gzip-wrapped
```
bytes 0..3    magic "TCF1"
bytes 4..7    uint32 LE  headerLength N
bytes 8..8+N  UTF-8 JSON header:
  { "grid": { "lat0": 37.0, "lon0": 32.5, "dlat": -0.25, "dlon": 0.25, "ny": 39, "nx": 31 },
    "times": ["2026-12-07T03:00Z", ...],        // valid time = end of accumulation window
    "vars": [
      { "name": "precip",  "unit": "mm",  "scale": 0.1, "offset": 0, "type": "u16", "accum": "step" },
      { "name": "snow",    "unit": "cm",  "scale": 0.1, "offset": 0, "type": "u16", "accum": "step" },
      { "name": "frzlvl",  "unit": "m",   "scale": 10,  "offset": -500, "type": "u16" }
    ],
    "missing": 65535 }
padding to 4-byte alignment
data: for each var, for each time, ny*nx uint16 LE, row-major north->south
```
- Size: 39 × 31 × 57 steps × 3 vars × 2 B ≈ 413 KB raw, about 100–160 KB gzip **[estimate; measure in M1]**.
- Client decode: `fetch(url) → res.body.pipeThrough(new DecompressionStream('gzip')) → arrayBuffer`. That is native in all current browsers, with no library. The file is stored as `application/octet-stream`, so the CDN does not double-decode.
- Why not JSON: 4–6× bigger and slow to parse on phones. Why not PNG-packed fields: workable, but lossy colour handling and 8-bit channels make 3 variables awkward. TCF is simpler to reason about.

## 4. Front end (Next.js on Vercel)

### 4.1 Stack
- Next.js (App Router), TypeScript, React. **No server rendering of the map**: the map is a client component loaded with `dynamic(() => import(...), { ssr: false })`.
- MapLibre GL JS plus the OpenFreeMap style (`positron` for light, `dark` for dark **[check that an OpenFreeMap dark style exists; else derive one from positron]**). The `mapbox-gl-rtl-text` plugin is self-hosted under `/public`.
- `terra-draw` (MIT) with its MapLibre adapter for freehand, circle and polygon drawing **[verify current adapter package name]**. `@turf/area` and `@turf/boolean-point-in-polygon` for summaries.
- i18n: `next-intl` (or a plain dictionary) with locales `ar` (default when the browser prefers Arabic) and `en`. Locale lives in the URL (`/ar`, `/en`) so shared links keep their language.
- Styling: CSS variables for theme tokens, CSS logical properties (`margin-inline-start`) everywhere so RTL needs no separate stylesheet.
- No analytics cookies. Vercel Web Analytics (cookieless, Hobby quota) is optional.

### 4.2 Routes
| Route | Kind | What it does |
|---|---|---|
| `/[locale]` | Static shell plus RSC | Renders the app chrome, injects `latest.json` (via `fetch(..., { next: { tags: ['manifest'] } })`) into the page as JSON, so first paint needs no extra request |
| `/[locale]/about` | Static | Sources, attribution, limits, method |
| `/api/manifest` | Route handler, cached with the same tag | Lets a long-open tab poll every 10 min for a newer run |
| `/api/revalidate` | Route handler (POST, secret) | Called by GitHub Actions, runs `revalidateTag('manifest')` |

The URL state of the map view is kept in the query string, e.g. `?l=snow&m=ecmwf&t=2026-12-10T06Z&z=8.2&c=31.53,35.10`, so links are shareable and the back button works.

### 4.3 Client modules
```
src/
  app/[locale]/page.tsx            shell + manifest injection
  components/
    MapView.tsx                    MapLibre map, basemap style per theme+locale
    overlay/FieldLayer.ts          custom layer: canvas (M2) -> WebGL (M4)
    overlay/palette.ts             snow/rain band definitions (shared with legend)
    overlay/terrain.ts             DEM loader + snow-line phase split
    TopBar.tsx                     search, layer switch, model switch, freshness pill
    Timeline.tsx                   day chips, hour scrubber, play/pause
    Legend.tsx
    DrawTools.tsx                  terra-draw wrapper
    AreaSummary.tsx                totals, peak, sparkline chart
    PointPopup.tsx                 Open-Meteo direct fetch + 48 h chart
    CompareSwipe.tsx               swipe divider, synced views
  data/
    manifest.ts                    types + polling
    tcf.ts                         fetch + gunzip + decode TCF
    fieldStore.ts                  LRU of decoded steps; prefetch next N steps
    derive.ts                      snow/rain from precip + frzlvl + DEM; accumulations
  i18n/ ar.json en.json
```

### 4.4 Performance budget (mobile, 4G)
- JS for first load ≤ 250 KB gzip (MapLibre is about 220 KB gzip and lazy-loaded right after the shell paints).
- First data chunk (days 1–7, one model) about 150 KB. Days 8–15 load on demand when the user taps day 8+.
- DEM PNG about 100 KB, loaded after first paint. Until it arrives, snow is drawn from the raw model field.
- Overlay redraw ≤ 16 ms on a mid-range phone for one step. Canvas path: render at half resolution and let the GPU scale it up.

## 5. Elevation-aware rendering (algorithm)

For each screen pixel (or fragment) at lon/lat (x, y), valid time t:
```
P   = bilinear(precip[t], x, y)                // mm in this step
FL  = bilinear(frzlvl[t], x, y)                 // m ASL
SL  = FL - DELTA                                // snow line, DELTA = 300 m (tunable)
z   = dem(x, y)                                 // m ASL, 0.02° grid, bilinear
f   = clamp((z - SL) / 300 + 0.5, 0, 1)         // snow fraction, 300 m transition
snowCm = P * f * 0.7                            // terrain-adjusted
rainMm = P * (1 - f)
```
- "Raw model" mode uses the model's own `snow[t]` and `precip[t] - snow[t]/0.7` instead.
- Accumulated mode ("Total until") sums steps from the run start, or from now, to t. Sums are cached per step.
- The snow-line overlay is a contour of `z == SL`, drawn as a dashed line where precipitation is above 0.2 mm.

## 6. Open-Meteo-first plan, then GRIB (no frontend change)

The **contract** between pipeline and app is only `latest.json` plus TCF files. Any producer that writes them is acceptable.

| Phase | Producer | Grid | What changes |
|---|---|---|---|
| 1 (v1) | `ingest-openmeteo.ts` (Node) | 0.25° days 1–7, 0.5° days 8–15 | — |
| 1.5 (optional) | `ingest-om-files.py`, reading Open-Meteo's AWS `.om` database | 0.25° all days | No API quota or 429 risk |
| 2 | `ingest-ecmwf.py` (`ecmwf-opendata` client plus `eccodes`/`xarray`), `ingest-gfs.py` (byte-range GRIB from `noaa-gfs-bdp-pds` using `.idx`) | **0.1°** ECMWF, 0.25° GFS | New `grid` in the TCF header. Optional `ptype` var. The app reads grid params from the header, so nothing changes in the frontend |
| 3 | Add `ecmwf-ens` or `aifs-ens` probability files | 0.25° | New layer "chance of snow ≥ 1 cm". This is a UI addition, not a change |

GRIB phase details:
- ECMWF: download only `tp`, `sf`, `ptype` (sfc) and `t`, `gh` at 1000/925/850/700/600 hPa for 00z/12z, steps 0–360. Crop to the box. Derive the freezing level by interpolating between pressure levels (or use `deg0l` if it is in open data).
- GFS: for each step, read the `.idx`, then fetch the byte ranges for `APCP:surface`, `CSNOW:surface`, `HGT:0C isotherm`. Crop the box. GFS `APCP` alternates between 3 h and 6 h buckets in a run, so de-accumulate carefully.
- Bigger 0.1° files (about 3–4 MB raw per run) should be split into **5 chunks of 3 days**. That is 6 puts per run and 24 per day, about 720 per month, still under 2,000.
- Runtime estimate 4–8 min per run on a GitHub runner **[estimate]**. Python with `eccodes` from pip wheels.

## 7. Failure handling
- Pipeline failure never touches the live manifest. The app keeps showing the last good run, and the freshness pill turns amber when the run is older than 18 h and red when older than 36 h.
- If one chunk fails to load in the browser, the app shows an inline retry on the timeline. Other days stay usable.
- If OpenFreeMap fails, a minimal built-in style (coastline GeoJSON from Natural Earth, about 50 KB, public domain) is used, so forecasts still show.
- If the browser has no WebGL, a canvas fallback draws the overlay over a static coastline map.

## 8. Security and privacy
- No accounts, no cookies, no stored user locations. "My location" stays in the browser.
- The revalidate endpoint needs a secret. Blob write tokens live only in GitHub secrets.
- CSP allows only our domain, `*.public.blob.vercel-storage.com`, `tiles.openfreemap.org`, `api.open-meteo.com` and `geocoding-api.open-meteo.com`.
