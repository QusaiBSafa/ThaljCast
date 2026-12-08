# Direct-file (GRIB) pipeline plan

Status: investigation, branch `feat/direct-grib-pipeline`, 2026-12-08. Nothing here has been run against the live hosts yet.

**Evidence tags.** **VERIFIED** means read from an official or primary source (URL given). **ASSUMED** means not checked; the implementation must confirm it at runtime as described. "Repo" means read from this repository's code.

**Sandbox reachability check (2026-12-08).** `curl https://noaa-gfs-bdp-pds.s3.amazonaws.com/` and `curl https://data.ecmwf.int/forecasts/` both failed with `CONNECT tunnel failed, response 403` (the sandbox proxy refuses them). WebFetch of both URLs, of the NCO 0.25° inventory page (`https://www.nco.ncep.noaa.gov/pmb/products/gfs/gfs.t00z.pgrb2.0p25.f000.shtml`) and of one ECMWF Confluence page needed an approval that nobody answered, so those pages were not read. **No byte of real GRIB was downloaded.** Everything about file contents must be confirmed by the first GitHub Actions run (see section 9).

---

## 1. What production produces today (repo)

| Item | Value | Source in repo |
|---|---|---|
| Models | `ecmwf` (Open-Meteo `ecmwf_ifs025`), `gfs` (Open-Meteo `gfs013`, labelled "GFS 0.11°") | `scripts/ingest/openmeteo.ts` |
| Runs | 00 and 12 UTC only (`ALLOWED_INIT_HOURS`) | `runs.ts` |
| Domain | lat 27.5–37.0, lon 32.5–40.0 (`DOMAIN`) | `grid.ts` |
| Chunk `d01-07` | hours (0,168], step 3 h, grid 0.25° → ny 39 × nx 31 = 1,209 cells | `build.ts` `CHUNKS` |
| Chunk `d08-15` | hours (168,360], step 6 h, grid 0.5° → ny 20 × nx 16 = 320 cells | `build.ts` |
| Grid order | row 0 = north edge (lat0 37.0, dlat −step), west to east (lon0 32.5) | `grid.ts` `makeGrid` |
| Point selection | `cell_selection=nearest`, `elevation=nan` (raw model cell, **no** elevation downscaling) | `openmeteo.ts` `buildUrl` |
| `precip` | mm per step, sum of Open-Meteo hourly `precipitation` over (end−step, end], u16 scale 0.1, `accum:"step"` | `build.ts` `SPECS`, `aggregate.ts` |
| `snow` | cm per step, sum of Open-Meteo hourly `snowfall` (Open-Meteo converts snow water equivalent with 0.7 cm per mm), u16 scale 0.1 | `build.ts` |
| `frzlvl` | m ASL, instantaneous at the step's end hour, scale 10, offset −500. Taken from `freezing_level_height` if present, else derived by `freezingLevel()` from T and Z at 1000/925/850/700 hPa (the case for both models, per code comments) | `freezing.ts`, `openmeteo.ts` |
| Rain | not stored; the app computes `precip − snow/0.7` | `src/data/store.ts`, `src/lib/cityOutlook.ts` |
| Terrain split | app derives snow from `precip` + `frzlvl` + DEM (snow line = frzlvl − 300 m); raw `snow` is used for "raw model" mode, city outlooks and the manifest summary | `docs/architecture.md` §5 |
| Validation | ≥95% finite cells; precip 0..500 mm per step; snow ≥ 0; frzlvl dropped if <5% finite | `build.ts` |
| Files | `runs/{model}/{YYYYMMDDHH}/{d01-07,d08-15}.tcf.gz` + `manifest/latest.json` (hard-coded `MANIFEST_PATH`) | `pipeline.ts`, `store.ts` |
| Manifest | schema 1; per model `label, source:"open-meteo", run, availableAt, chunks[{url,fromHour,toHour,stepHours,grid,bytes}], summary{maxSnowCm,maxRainMm}, previousRuns` (3 kept); `attribution: ["open-meteo","ecmwf","noaa"]` | `manifestBuild.ts`, `src/lib/manifest.ts` |
| Retention | runs older than the newest + 3 are deleted with `del(urls)`; URLs derived by replacing the run key in a known URL (`urlForRun`) | `pipeline.ts`, `runs.ts` |
| Revalidation | `POST $SITE_URL/api/revalidate` with `x-revalidate-secret`; skipped with a warning if either is unset | `pipeline.ts` |
| Site read | `getManifest()` (`"use cache"`, tag `manifest`, revalidate 600 s) fetches `process.env.MANIFEST_URL`; demo data if unset or 404 | `src/lib/data.ts` |
| Point popup | browser calls Open-Meteo directly (not our quota) and is **not** affected by this plan | `src/data/point.ts` |

The frontend reads grid parameters from the TCF header and chunk ranges from the manifest (`src/data/store.ts`), so a GRIB producer only has to write the same two artefacts.

---

## 2. Source data

### 2.1 NOAA GFS (AWS bucket `noaa-gfs-bdp-pds`)

| Item | Value | Tag |
|---|---|---|
| Key layout | `https://noaa-gfs-bdp-pds.s3.amazonaws.com/gfs.YYYYMMDD/HH/atmos/gfs.tHHz.pgrb2.0p25.fFFF` (+ `.idx`) | VERIFIED: Herbie docs list exactly this AWS URL ([herbie GFS](https://herbie.readthedocs.io/en/stable/gallery/noaa_models/gfs.html)) |
| Products | `pgrb2.0p25` common fields 0.25°, `pgrb2b.0p25` uncommon fields, `pgrb2.0p50`, `pgrb2.1p00` | VERIFIED (same Herbie page, NCO [NOMADS list](https://www.nco.ncep.noaa.gov/pmb/products/gfs/nomads/)) |
| Forecast hours (0.25°) | hourly 0–120, 3-hourly 120–384 (since 2021-06-12) | VERIFIED ([Earth Engine GFS0P25](https://developers.google.com/earth-engine/datasets/catalog/NOAA_GFS0P25?hl=nb)) |
| Cycles | 00/06/12/18 UTC | VERIFIED (NCO NOMADS list) |
| Full 0.25° file size | ~460–495 MB per hour (GDAS listing, same product family) | VERIFIED as order of magnitude ([NCEP listing](https://ftp.ncep.noaa.gov/data/nccf/com/gfs/prod/gdas.20250508/00/atmos/?C=S&O=A)) |
| `.idx` format | text lines `N:byteOffset:d=YYYYMMDDHH:VAR:LEVEL:TIMERANGE:`; a message ends where the next starts | VERIFIED from wgrib2 examples ([unmerge_fcst](https://cpc.ncep.noaa.gov/products/wesley/wgrib2/unmerge_fcst.html)) |
| Byte-range download using `.idx` | the documented way to fetch only some messages | VERIFIED as a method ([CPC note](https://ftp.cpc.ncep.noaa.gov/CORe/random_notes/ids_fast_downloading.txt)); S3 honouring `Range:` ASSUMED (standard S3 behaviour) |
| Model version | GFS v16.x operational; GFSv17 moved from Oct 2026 to **late 2027**, with "significant folder directory structure and name changes" | VERIFIED ([PNS 26-29 updated](https://www.weather.gov/media/notification/pdf_2026/pns26-29_Updated_Science_for_GFSv17_aaa.pdf)) |
| v17 product removals | proposal removes the time-averaged CRAIN/CSNOW/CFRZR/CICEP records from `pgrb2` | VERIFIED ([PNS 26-30](https://www.weather.gov/media/notification/pdf_2026/pns26-30_CommentsGFSv17_ProductRemoval.pdf)) |
| Publication delay | unknown; architecture docs guess 3.5–5 h after cycle | ASSUMED. Runtime: HEAD the `.idx` of the last hour we need (f360) and treat the run as complete only when it exists; log its `Last-Modified` as `availableAt` |
| AWS retention | long enough for this use (days at least) | ASSUMED |

**Fields we need (names as they appear in `.idx`).** VERIFIED from the NCO inventory of `gfs.t00z.pgrb2.0p50.f003` ([page](https://www.nco.ncep.noaa.gov/pmb/products/gfs/gfs.t00z.pgrb2.0p50.f003.shtml), 743 records, page dated 2021). The 0.25° file was **not** read (approval blocked); same field set ASSUMED. Runtime: log every matched line per file.

| Purpose | `.idx` match | Notes |
|---|---|---|
| Precipitation | `APCP:surface:0-N hour acc fcst` (or `0-D day acc fcst` when N is a multiple of 24) | Each file has **two** APCP records: a 6-h "bucket" one (`6-9 hour acc`) and a run-total one (`0-9 hour acc`); for hours 1–6 both read `0-N`. VERIFIED (unmerge_fcst page). **Use the record whose range starts at 0**; parse `N hour`/`D day` into hours |
| Frozen fraction | `CPOFP:surface:N hour fcst` | "Percent frozen precipitation", instantaneous. VERIFIED present in 0p50 f003. Value range/sentinel (e.g. negative where no precip) ASSUMED → clamp to 0..100 |
| Categorical snow | `CSNOW:surface:N hour fcst` (instant) and `CSNOW:surface:A-N hour ave fcst` | Both VERIFIED in 0p50 f003; the "ave" one is slated for removal in v17. Only for diagnostics |
| Freezing level (direct) | `HGT:0C isotherm:N hour fcst`, `HGT:highest tropospheric freezing level` | VERIFIED present. Which crossing "0C isotherm" means when there are several, and its value when the surface is below 0 °C: ASSUMED unknown |
| Freezing level (as production) | `TMP:1000 mb`, `TMP:925 mb`, `TMP:850 mb`, `TMP:700 mb`, `HGT:` same levels | Standard pgrb2 levels, ASSUMED present (inventory not read); runtime check |
| Snow on ground | `WEASD:surface`, `SNOD:surface` | VERIFIED present; **not** snowfall (they include melt), not used |
| Accumulated snowfall | `ASNOW`, `TSNOWP`, `FROZR` | **Not present** in the 0p50 pgrb2 inventory and not in `sfluxgrbf001` (VERIFIED, [sflux inventory](https://www.nco.ncep.noaa.gov/pmb/products/gfs/gfs.t00z.sfluxgrbf001.grib2.shtml)) |

**Key finding for GFS snow.** GFS `pgrb2` has **no accumulated snowfall field**. Snow must be derived: `snowWE_mm = ΔAPCP_mm × clamp(CPOFP,0,100)/100`, computed per **hour** for f001–f120 (hourly files) and per 3 h for f123–f360, then `snow_cm = snowWE_mm × 0.7`. CPOFP is instantaneous, so the fraction at the end of each interval is applied to the whole interval; NOAA's own note warns this is only an estimate ([CPC snowfall note](https://ftp.cpc.ncep.noaa.gov/CORe/random_notes/snowfall.txt), VERIFIED). Open-Meteo documents its GFS snowfall the same way, "the frozen fraction of precipitation … 0.7 cm per mm" ([Open-Meteo GFS API](https://open-meteo.com/en/docs/gfs-api), VERIFIED), but does not name the field; that it uses CPOFP is ASSUMED. Fallback if CPOFP turns out unusable: `ΔAPCP × CSNOW(instant)`.

### 2.2 ECMWF open data (IFS, `oper` = control/former HRES)

| Item | Value | Tag |
|---|---|---|
| URL pattern | `[ROOT]/[yyyymmdd]/[HH]z/[model]/[resol]/[stream]/[yyyymmdd][HH]0000-[step][U]-[stream]-[type](-[levtype]).[format]` | VERIFIED ([file format](https://confluence.ecmwf.int/x/C539Kw)) |
| Example | `https://data.ecmwf.int/forecasts/20250901/00z/ifs/0p25/oper/20250901000000-6h-oper-fc.index` | VERIFIED ([ECMWF forum](https://forum.ecmwf.int/t/valid-date-range-to-retrieve-ifs-forecasts-from-ecmwf-open-data/14225)) |
| Steps, `oper fc` | 00/12 UTC: 0–144 by 3, 150–360 by 6. 06/18 UTC: 0–144 (or 0–90 per the newer page) | VERIFIED ([open data](https://www.ecmwf.int/en/forecasts/datasets/open-data), [DAC page](https://confluence.ecmwf.int/spaces/DAC/pages/272310539/ECMWF%2Bopen%2Bdata%2Breal-time%2Bforecasts%2Bfrom%2BIFS%2Band%2BAIFS)) |
| Pressure levels | 1000, 925, 850, 700, 600, 500, 400, 300, 250, 200, 150, 100, 50 (10) hPa | VERIFIED (open data page) |
| Params we need | `tp` total precipitation (ID 228, 12 bits/value), `sf` snowfall water equivalent (ID 144, 11 bits), `t` and `gh` on pressure levels; optional `ptype` (260015), `2t` (167) | VERIFIED (open data page parameter table) |
| `deg0l` (0 °C isotherm) | **not listed** in open data | VERIFIED absent from the table → derive from `t`/`gh` like production |
| Units / accumulation | `tp`, `sf`: metres of water, accumulated from step 0 | `sf` "m of water equivalent" VERIFIED ([param table](https://confluence.ecmwf.int/x/YBUuFQ)); "accumulated from the beginning of the forecast" VERIFIED for `tp` in S2S/TIGGE definitions ([tp](https://confluence.ecmwf.int/spaces/S2S/pages/27399606/Total%2Bprecipitation)); for open data ASSUMED identical. Runtime: read `units`, `stepType`, `startStep`/`endStep` keys with ecCodes and fail if not `accum` from 0 |
| Index files | swap `.grib2` for `.index`; one JSON record per field with `_offset` and `_length` for HTTP range requests | VERIFIED ([ecmwf-opendata page](https://confluence.ecmwf.int/plugins/viewsource/viewpagesrc.action?pageId=738041083)); other keys (`param`, `levtype`, `levelist`, `step`) ASSUMED; log them |
| Packing | GRIB2 with CCSDS compression since July 2023; per-parameter bits-per-value | VERIFIED (open data page) |
| Mirrors | ECMWF portal, AWS ([registry](https://registry.opendata.aws/ecmwf-forecasts/)), Azure (SAS token), Google | VERIFIED (DAC page, open data page). AWS bucket name/region (`ecmwf-forecasts`) ASSUMED → use the `ecmwf-opendata` client with `source="aws"` instead of hand-built URLs |
| Portal limit | 500 simultaneous connections | VERIFIED ([ecmwf-opendata README](https://github.com/ecmwf/ecmwf-opendata)) |
| Rolling archive | most recent 12 runs (~2–3 days) on the portal; cloud mirrors keep longer | VERIFIED (open data page; DAC page says portal "approximately 4 days") |
| Release time | 0.25° "at the end of the real-time dissemination schedule"; 0.1° two hours later | VERIFIED (open data page). Real-time Set I schedule for 00 UTC steps 150–360: 06:27→07:34 UTC ([Set I](https://www.ecmwf.int/node/28197), VERIFIED); so open 0.25° 00z complete ≈ 07:35–08:00 UTC, 12z ≈ 19:35–20:00 UTC (ASSUMED). Runtime: wait until the step-360 `.index` exists |
| **20 Oct 2026 change (IFS Cycle 50r1)** | new **0.1°** tier alongside 0.25° for IFS streams (AIFS stays 0.25°); at 0.1° files split into `-sfc` and `-pl`, 0.25° stays one combined file without suffix; per-parameter bits-per-value reduction; 0.1° published 2 h after 0.25°; ecCodes ≥ 2.42.0 recommended | VERIFIED (open data page, DAC page, file format page) |
| Python client | `pip install ecmwf-opendata`; `Client(source="ecmwf"|"aws"|"azure"|"google", model="ifs", resol="0p25"|"0p1")`; `retrieve(date, time, type="fc", step=[...], param=[...], levelist=[...], target=...)` | VERIFIED (README, PyPI) |
| Licence | CC BY 4.0 + ECMWF Terms of Use | VERIFIED (open data page) |

**Key finding for ECMWF snow.** ECMWF open data **has `sf`** (snowfall, m water equivalent, accumulated). Snow per step = `Δsf × 1000 mm × 0.7 cm/mm`. Production uses the same 0.7 factor (`SNOW_CM_PER_MM` in `build.ts`), and Open-Meteo `ecmwf_ifs025` is built from this same 0.25° open-data grid, so ECMWF results should match production very closely.

**What 50r1 means for us.** Stage 1 stays on 0.25° (same grid as production, one combined file per step, published earlier). The 0.1° tier (from the same ~9 km model) is a Stage 3 upgrade: `d01-07` at 0.1° would be 96 × 76 = 7,296 cells, and the app already reads the grid from the TCF header. Fewer bits per value means slightly coarser quantisation than before; irrelevant at our scale 0.1 mm.

---

## 3. Recommended stack

**Python (ecCodes) for download + decode + crop, TypeScript for everything after** (aggregation, `freezingLevel()`, validation, TCF, Blob, manifest). The TS side already exists and is tested; only a new point source is needed.

| Option | Decodes GFS (complex/JPEG2000 packing) | Decodes ECMWF (CCSDS) | Install on ubuntu-latest | Verdict |
|---|---|---|---|---|
| **Python `eccodes` (+ `numpy`, `requests`, `ecmwf-opendata`)** | yes | yes | `pip install eccodes` ships the ecCodes binary (via `eccodeslib`) since 2.37/2.43, no apt needed. VERIFIED ([PyPI eccodes](https://pypi.org/project/eccodes/)) | **Recommended** |
| cfgrib / xarray / earthkit | yes (on ecCodes) | yes | pip | Works, but adds xarray/pandas and hides duplicate APCP records; unnecessary |
| pygrib | yes | needs ecCodes with AEC | pip | No advantage |
| Herbie | wraps idx + ranges for GFS | partial | pip | Nice, but extra layer; our idx logic is ~50 lines |
| `wgrib2` CLI | yes | CCSDS support depends on build | no official apt package (ASSUMED); build from source or conda | Avoid |
| Pure JS/TS GRIB2 decoder | would need complex packing + JPEG2000 + CCSDS/AEC | — | npm | No maintained decoder covering all three found (not exhaustively searched, ASSUMED). Avoid |

Exact install (workflow step):

```bash
python -m pip install --upgrade pip
pip install -r scripts/grib/requirements.txt   # eccodes>=2.42, numpy, requests, ecmwf-opendata (pin exact versions when first green)
python -m eccodes selfcheck                     # prints "Found: ecCodes vX. Your system is ready."
```

Decode with plain ecCodes: `h = eccodes.codes_new_from_message(buf)`, read `Ni, Nj, latitudeOfFirstGridPointInDegrees, longitudeOfFirstGridPointInDegrees, iDirectionIncrementInDegrees, jScansPositively, shortName, typeOfLevel, level, stepRange, units`, `values = codes_get_values(h).reshape(Nj, Ni)`, crop, `codes_release(h)`. Compute crop indices from these keys; never hard-code grid origin (GFS runs lon 0→359.75; ECMWF 0.25° open data is ASSUMED −180→179.75). Our domain (lon 32.5–40) needs no wrap in either case. All our points are multiples of 0.25°, so cropping is exact index selection, no interpolation ("nearest" in production picks the same cell for ECMWF).

**Intermediate format (Python → TS).** Per model and run, `$OUT/<model>/<YYYYMMDDHH>/`:
- `meta.json`: `{ model, run:"2026-12-08T00:00Z", availableAt, grid:{lat0:37,lon0:32.5,dlat:-0.25,dlon:0.25,ny:39,nx:31}, hours:[…native valid hours…], vars:{ precip_acc:"mm", snow_acc:"mm", t1000:"C",…, gh700:"m" }, offsets:{ "<var>/<hour>": byteOffset }, log:[ matched idx/index lines, message lengths ] }`
- `fields.f32`: concatenated little-endian float32 arrays, ny×nx each, NaN = missing.
- Only the 0.25° domain is written; the 0.5° chunk is a subsample (every second row/column, exact because 0.5° points ⊂ 0.25° points).
- `precip_acc`, `snow_acc` are **accumulated from run start** for both models (GFS: Python sums its hourly/3-hourly snow increments). TS de-accumulates. This keeps model-specific logic in Python and keeps TS uniform.

---

## 4. Parameter mapping

| TCF var | GFS (pgrb2.0p25) | ECMWF (oper fc 0.25°) | Conversion |
|---|---|---|---|
| `precip` (mm/step) | `APCP` run-total record (`0-N`), kg m⁻² = mm | `tp`, m | ECMWF ×1000; Δ between consecutive native hours; clamp small negatives (> −0.05 mm) to 0, larger → error |
| `snow` (cm/step) | ΔAPCP × CPOFP/100 per native interval, accumulated | `sf`, m water equivalent | mm WE × 0.7 |
| `frzlvl` (m ASL) | `freezingLevel()` from `TMP`/`HGT` at 1000/925/850/700 mb (as production). Log `HGT:0C isotherm` beside it for comparison | `freezingLevel()` from `t`/`gh` at 1000/925/850/700 hPa | K→°C; `gh` is already metres (GRIB2 gpm) ASSUMED; check `units` key |

**Native steps → chunk steps.** Convert native accumulations to an hourly series by spreading each native interval's amount evenly over its hours, then reuse the existing `sumBuckets()`/`buildChunk()` unchanged:

| Range | GFS native | ECMWF native | Chunk needs |
|---|---|---|---|
| 0–120 h | 1 h | 3 h | 3 h → exact |
| 120–144 h | 3 h | 3 h | 3 h → exact |
| 144–168 h | 3 h | **6 h** | 3 h → ECMWF 6-h amount split 50/50 (Open-Meteo also has only 6-h data here; how it spreads it is ASSUMED even, check in validation) |
| 168–360 h | 3 h | 6 h | 6 h → exact |

`frzlvl` is instantaneous: compute at native hours, linearly interpolate in time to chunk end hours that are not native (ECMWF 147, 153, 159, 165).

---

## 5. Download size, run time, Actions minutes

Messages per run (00/12, to 360 h):

| Model | Files | Messages | Message size | Volume per run |
|---|---|---|---|---|
| GFS | f001–f120 hourly (120) + f123–f360 3-hourly (80) = 200 `.idx` + 200 files | APCP + CPOFP in all 200 = 400; + 8 PL (TMP, HGT × 4) + 1 `HGT:0C` at the 88 chunk-end hours = 792; total ≈ 1,192 | ~0.3–1 MB each (global 1440×721; ≈ 490 MB / ~740 records average) ASSUMED | **~0.4–1.2 GB** ASSUMED |
| ECMWF | 84 steps (3…144 by 3, 150…360 by 6), 84 `.index` | `tp`, `sf` + `t`, `gh` × 4 levels = 10 per step → 840 | ~0.3–1 MB (9–12 bits/value, CCSDS) ASSUMED | **~0.3–0.8 GB** ASSUMED |

Runtime: log `sum(_length)` and wall time per model; that replaces these guesses. Cheap reductions if needed: GFS 3-hourly instead of hourly for f001–f120 (−80 files of 2 messages, coarser CPOFP sampling); GFS `pgrb2.0p50` for d08-15 (our grid there is 0.5°; ~¼ the bytes; ASSUMED same fields); GFS `HGT:0C isotherm` instead of 8 PL messages (but then frzlvl differs from production's method).

Estimated job time (ASSUMED, to be measured): setup (checkout, Node + `npm ci`, Python + pip) 1–2 min; downloads with 8–16 parallel range requests 2–5 min for both models; decode ~2,000 messages at ~20–60 ms each ≈ 1–2 min; build + upload < 1 min. **≈ 5–10 min when both models have a new run.** Set `timeout-minutes: 45` for the first runs.

Actions minutes. The repo is **public** (`gh api repos/QusaiBSafa/thaljcast` → `"private": false`), and standard GitHub-hosted runners are free in public repos (VERIFIED, [GitHub billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)). For a private repo, GitHub Free includes $12/month at $0.006/min for Linux 2-core = 2,000 min (VERIFIED, same page), and each job is rounded up to whole minutes (VERIFIED, [about billing](https://docs.github.com/en/billing/managing-billing-for-github-actions/about-billing-for-github-actions)).

| Schedule | Runs/day | Billed min/day (ASSUMED durations) | Min/month | Fits 2,000 if private? |
|---|---|---|---|---|
| Today: cron `7,37 * * * *` (Open-Meteo), `ingest` + `heartbeat` jobs each ≥ 1 min | 48 | ~96+ | ~2,900+ | No (irrelevant while public) |
| GRIB on the same 30-min cron | 48 | 44 no-op × 2 + 4 × ~10 ≈ 130 | ~3,900 | No |
| GRIB, polling only when runs are due (e.g. GFS ~04–06 & 16–18 UTC, ECMWF ~07:30–09 & 19:30–21 UTC; 8–10 polls/day), first step a 2-second `curl -I` that exits before `npm ci`/pip when nothing is new | 8–10 | ~4 × 10 + 6 × 1 ≈ 46 | ~1,400 | Yes |
| Preview branch (Stage 1) | manual only | ~10 per run | small | Yes |

Bandwidth: we download ≈ 1–2 GB per cycle pair from public buckets (AWS open-data egress is not charged to the reader, ASSUMED). Upload to Blob is unchanged (~0.2 MB per run). Be polite: cap concurrency at 16, retry with backoff on 429/503, and use AWS for ECMWF to stay away from the portal's 500-connection limit.

---

## 6. Output equivalence and validation

### 6.1 Expected differences from production

| Source of difference | ECMWF | GFS | Expected size |
|---|---|---|---|
| Grid | identical 0.25° open-data grid | production uses Open-Meteo `gfs013` (0.11°, labelled "GFS 0.11°"); we use NCEP's 0.25° `pgrb2` | GFS: per-cell, per-step differences can be large in showers and over mountains (tens of %, ASSUMED); domain totals should agree within ~10% (ASSUMED) |
| Elevation | none: production already asks for `elevation=nan`, `cell_selection=nearest` | none | 0 |
| Time interpolation | 3-h/6-h natives → Open-Meteo hourly → our sums. Should cancel except where 6-h ECMWF data feeds 3-h steps (144–168 h) | GFS hourly to 120 h | small |
| Snow derivation | same `sf` field | CPOFP-based estimate vs Open-Meteo's (unknown exact) method | GFS snow could differ noticeably; validate |
| Freezing level | same PL method (`freezing.ts`) | production derives from Open-Meteo's GFS **0.25°** pressure fields ("GFS Pressure Variables 0.25°", VERIFIED Open-Meteo GFS page) → same as ours | ≤ ~20 m (rounding) |
| Storage rounding | Open-Meteo stores compressed/rounded values (ASSUMED) | same | ≤ 0.1 mm, ≤ 0.1 K |
| Run selection | must compare the **same** run | same | — |

### 6.2 Comparison method (implemented as `scripts/ingest/compare.ts`)

1. Preview job runs with `--run <YYYYMMDDHH>` equal to production's current run (production manifest `models.<id>.run`). ECMWF keeps ~12 runs, so compare within 2 days.
2. `npm run compare -- --a <prod manifest URL> --b <preview manifest URL> --model ecmwf|gfs` downloads both chunk pairs, decodes with `parseTcf`, and checks:
   - headers: identical grid, times, var names/units;
   - every cell, every step: bias, MAE, max |diff|, 99th percentile |diff| for `precip`, `snow`, `frzlvl`;
   - domain totals per step (sum of `precip`, sum of `snow`);
   - "any snow ≥ 0.5 cm" area overlap per day (the same agreement measure the UI uses);
   - point table at fixed locations (bilinear, as `cityOutlook.ts`): Hebron 31.53/35.10, Jerusalem 31.78/35.23, Ramallah 31.90/35.20, Bethlehem 31.70/35.20, Nablus 32.22/35.26, Gaza 31.50/34.47, Amman 31.95/35.93, Irbid 32.55/35.85, Karak 31.18/35.70, Tafila 30.84/35.60, Ras an-Naqab 30.00/35.49, Wadi Musa 30.32/35.48, Aqaba 29.53/35.01, Beirut 33.89/35.50, Faraya/Mzaar 34.01/35.85, Cedars 34.25/36.05, Mount Hermon 33.42/35.86, Safed 32.96/35.50, Damascus 33.51/36.29, Homs 34.73/36.72, Aleppo 36.20/37.16, Dead Sea 31.50/35.50. Also include every city in `src/lib/cities.ts`;
   - output: Markdown table to the job summary (`$GITHUB_STEP_SUMMARY`) and JSON artefact.
3. Proposed acceptance (tune after the first two comparisons):
   - **ECMWF**: 99% of cell-steps |Δprecip| ≤ 0.2 mm; |Δsnow| ≤ 0.2 cm; |Δfrzlvl| ≤ 50 m; domain precip total per step within 2%.
   - **GFS**: domain precip total per day within 10%; Pearson r ≥ 0.8 for precip over all cell-steps with either side > 0.5 mm; frzlvl median |Δ| ≤ 50 m; daily "any snow" area overlap ≥ 80% on days where either side has snow.
   - Repeat on ≥ 4 runs including at least one snow event before Stage 1 is called done.

---

## 7. Isolation (preview cannot touch production)

### 7.1 Facts

- Store code hard-codes `MANIFEST_PATH = "manifest/latest.json"` and run paths `runs/...` (repo).
- Deletes go through `del(urls)` with URLs derived from manifest entries (`urlForRun`) (repo). Whatever manifest the job reads decides what it may delete.
- Vercel Blob Hobby: 1 GB storage, 10,000 simple and **2,000 advanced operations (uploads/copy/list) per month**, `del()` free; usage is shared across the account (VERIFIED, [Blob pricing](https://vercel.com/docs/vercel-blob/usage-and-pricing)). Stores are unlimited on every plan and "Use separate stores to isolate … environments" (VERIFIED, same page). Production uses 3 puts per model per run → ~360/month; the preview adds about the same.
- GitHub `schedule` runs only on the latest commit of the default branch (VERIFIED, [events docs](https://docs.github.com/en/enterprise-server@2.22/actions/learn-github-actions/events-that-trigger-workflows)). `workflow_dispatch` needs the workflow file to be on the default branch (VERIFIED, [manually run a workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)). **A new workflow file that exists only on this branch cannot be started with "Run workflow".** `push` triggers do run on any branch.
- The existing `ingest.yml` **is** on `main`, so anyone can dispatch it and pick this branch in the UI. That would run the branch's code with the `prod` environment's token and production `MANIFEST_URL`. The branch copy must refuse that (task T0).
- Vercel Preview env vars can be scoped to one Git branch; branch-specific values override other Preview values (VERIFIED, [env vars](https://vercel.com/docs/environment-variables), [changelog](https://vercel.com/changelog/environments-variables-per-git-branch)). Branch URLs look like `<project>-git-<branch>-<scope>.vercel.app` (VERIFIED pattern, `NEXT_PUBLIC_VERCEL_BRANCH_URL` example in [framework env vars](https://vercel.com/docs/environment-variables/framework-environment-variables)); slugging of `feat/direct-grib-pipeline` ASSUMED `feat-direct-grib-pipeline`. Env changes apply only to new deployments (VERIFIED, [environments](https://vercel.com/docs/deployments/environments)).
- `getManifest()` caches per deployment under tag `manifest`, revalidate 600 s (repo). A preview deployment therefore shows new preview data within ~10 min without `/api/revalidate`. `SITE_URL` (repo `src/lib/site.ts`) only affects canonical/OG URLs; on a preview it points at production, which is harmless.

### 7.2 Recommended setup

**Option A (preferred, needs the owner to do three clicks): separate Blob store.** Create Blob store `thaljcast-preview` (public). Do not connect it to Production. Put its read-write token in a **new** GitHub environment `preview` as `BLOB_READ_WRITE_TOKEN`, with deployment-branch rule `feat/direct-grib-pipeline`, plus variable `MANIFEST_URL` = `https://<preview-store>.public.blob.vercel-storage.com/preview/grib/manifest/latest.json`. The preview job then physically cannot write to or delete production objects.

**Option B (no new store): same store, prefix only.** Job uses the `prod` environment's token with `BLOB_PREFIX=preview/grib/`. Safety then depends on the code guards below. Unknown: whether the `prod` environment has a deployment-branch policy that blocks this branch (the API path was not readable here).

Both options use the same code guards.

### 7.3 Isolation checklist

| # | Item | Where | Check |
|---|---|---|---|
| 1 | `BLOB_PREFIX` env (default empty = production behaviour). `putRunFile` and `putManifest` write under `${prefix}runs/...` and `${prefix}manifest/latest.json` | `store.ts` | unit test with mocked `@vercel/blob` |
| 2 | When `--source grib`, refuse to start unless `BLOB_PREFIX` is non-empty (no accidental GRIB publish to production in Stage 1) | `cli.ts`/`index.ts` | test |
| 3 | When `BLOB_PREFIX` is set, `MANIFEST_URL` pathname must equal `/${prefix}manifest/latest.json`, else exit 1 | `store.ts` | test |
| 4 | `deleteUrls` throws if any URL's pathname does not start with `/${prefix}` (and, with empty prefix, if one starts with `/preview/`) | `store.ts` | test |
| 5 | Preview workflow passes **no** `SITE_URL` / `REVALIDATE_SECRET` (revalidation skipped with the existing warning) | workflow | log line "skipping revalidation" |
| 6 | Branch `ingest.yml`: `if: github.ref == 'refs/heads/main'` on the `ingest` job | `.github/workflows/ingest.yml` | dispatch on branch shows the job skipped |
| 7 | Separate `concurrency` group `ingest-grib-preview` | new workflow | — |
| 8 | Vercel: Preview env var `MANIFEST_URL` scoped to branch `feat/direct-grib-pipeline` = preview manifest URL; redeploy the branch | Vercel dashboard (owner) | `/api/manifest` on the branch URL shows `"source":"grib"` |
| 9 | Confirm the production deployment still serves `source:"open-meteo"` after each preview run | prod `/api/manifest` | — |
| 10 | Blob advanced-ops budget: preview ≤ 2 runs/day per model while testing | — | Vercel usage page |

Open points for the owner: (a) is the current Vercel `MANIFEST_URL` set for "All Environments"? If yes, today's previews already read production data, which is fine but must be overridden for this branch. (b) Deployment Protection on previews (Vercel Authentication) is ASSUMED on by default; viewers must be logged in to Vercel.

---

## 8. Licences and attribution

| Source | Licence | Requirement | Tag |
|---|---|---|---|
| NOAA GFS (NODD/AWS) | CC0-1.0; "There are no restrictions on the use of the data." | NOAA *requests* attribution for unaltered data; "it is not permissible to state or imply endorsement by or affiliation with NOAA. If you modify NOAA data, you may not state or imply that it is original, unaltered NOAA data." | VERIFIED ([AWS registry](https://registry.opendata.aws/noaa-gfs-pds), [bdp-pds](https://registry.opendata.aws/noaa-gfs-bdp-pds)) |
| ECMWF open data | CC BY 4.0 + ECMWF Terms of Use; commercial use allowed | Attribute ECMWF prominently: "based on data and products of the European Centre for Medium-Range Weather Forecasts (ECMWF)", "© [year] ECMWF", source www.ecmwf.int, licence link, and say whether data were modified | VERIFIED ([terms](https://apps.ecmwf.int/datasets/licences/general), [how to attribute](https://confluence.ecmwf.int/spaces/DAC/pages/576396026/How+can+I+attribute+and+cite+ECMWF+data)) |
| Open-Meteo | still needed for the point popup (browser calls) | keep `attrib.openmeteo`, reworded to cover the popup only | repo |

Proposed About text (EN; AR equivalent to be written):

- "Map forecasts: based on data and products of the European Centre for Medium-Range Weather Forecasts (ECMWF), © 2026 ECMWF, www.ecmwf.int, CC BY 4.0. ThaljCast has modified the data (cropped to the region, summed into 3- and 6-hour steps, snow converted to cm, freezing level derived)."
- "GFS: derived from NOAA/NCEP Global Forecast System data (public domain, CC0). Snowfall and freezing level are ThaljCast estimates, not original NOAA products. NOAA does not endorse ThaljCast."
- "Point forecasts in the popup: Open-Meteo (CC BY 4.0)."
- Map attribution control: "ECMWF · NOAA GFS (modified)" when `manifest.attribution` lacks `open-meteo`.

---

## 9. Unknowns that only a GitHub Actions run can settle

Make the first workflow run a **probe** (`--probe`: download one `.idx`/`.index` and one message per field, print matches, decode, crop, print min/max/units, write nothing to Blob):

1. AWS/ECMWF reachable from runners; S3 honours `Range:`; response times.
2. Exact `.idx` strings in `pgrb2.0p25` for APCP (both records, `day` wording at multiples of 24 h), CPOFP (present in every hourly file?), TMP/HGT at the 4 levels, `HGT:0C isotherm`.
3. CPOFP value range and its "no precipitation" sentinel.
4. ECMWF `.index` keys and values for `tp`, `sf`, `t`, `gh` (`levtype`, `levelist` types), and `ecmwf-opendata` `source="aws"` URLs.
5. ecCodes wheel decodes GFS packing (template 5.3 / 5.40) and ECMWF CCSDS (5.42); grid keys (`longitudeOfFirstGridPoint`, scan mode) for both.
6. Units: `tp`/`sf` in m and accumulated from 0; `gh` in gpm; TMP in K.
7. Real message sizes and total bytes; wall time per stage.
8. Publication timing: `Last-Modified` of GFS f360 `.idx` and ECMWF 360h `.index` relative to cycle time (log for a week, then set the poll schedule).
9. Whether the `prod` GitHub environment allows this branch (Option B only).

---

## 10. Staged plan

**Stage 1. GFS + ECMWF deterministic from GRIB on the preview** (tasks below).

**Stage 2. Ensembles and snow probability.** ECMWF ENS (`stream=enfo`, `type=ef`: control + 50 members in one file per step; `type=ep` probability products) VERIFIED to exist in open data (file format page); member count 51 and step range for `ef` ASSUMED to match `oper`. Only `tp` and `sf` are needed: ~2 × 51 × 85 ≈ 8,700 messages ≈ 3–5 GB per run (ASSUMED), so consider `aifs-ens` (0.25°) or ENS only to 240 h. GEFS: `gefs.YYYYMMDD/HH/atmos/pgrb2sp25` (0.25°) and `pgrb2ap5` (0.5°) on NOMADS (VERIFIED dir names, [SCN 26-57](https://www.weather.gov/media/notification/pdf_2026/scn26-57_GEFS_Shortwave_radiation_fix.pdf)); APCP and CSNOW present in `pgrb2a` (VERIFIED [geavg inventory](https://www.nco.ncep.noaa.gov/pmb/products/gens/geavg.t00z.pgrb2a.0p50.f003.shtml)); AWS bucket `noaa-gefs-pds` ASSUMED. New TCF var `psnow` (% chance ≥ 1 cm per day) and manifest model ids `ecmwf-ens`, `gefs` (requires widening `ModelId`, a UI change).

**Stage 3. More models and regions.** ECMWF 0.1°; DWD ICON (open data, regular lat-lon GRIB2 + bz2), Canadian GEM (MSC Datamart); Europe domain. All ASSUMED, not researched. Generalise `DOMAIN` into a per-region config and the manifest path into `regions/<id>/manifest/latest.json` (schema 2).

### 10.1 Stage 1 tasks

| ID | Task | Files | Acceptance |
|---|---|---|---|
| T0 | Guard the production workflow on non-main refs | `.github/workflows/ingest.yml`: add `if: github.ref == 'refs/heads/main'` to job `ingest` | dispatching "ingest" on the branch skips the job; `main` unaffected after merge |
| T1 | Blob prefix + safety guards (checklist §7.3 rows 1–4) | `scripts/ingest/store.ts` (export `blobPathFor(prefix, path)`; `MANIFEST_PATH` stays the suffix), new `scripts/ingest/store.test.ts` (`vi.mock("@vercel/blob")`) | tests: prefixed pathnames for put; mismatched `MANIFEST_URL` → error; foreign URL in `deleteUrls` → throws and calls no `del` |
| T2 | Source abstraction | `pipeline.ts`: replace `source: DataSource` + `fetchChunkPoints` with `PointSource { kind:"open-meteo"|"grib"; runMeta(model): Promise<RunMeta>; chunkPoints(model, run, def, args): Promise<PointHourly[]> }`; move batching into `openmeteo.ts` as `openMeteoPointSource(ds)`; keep the "empty newest run → fall back 12 h" logic Open-Meteo-only. `manifestBuild.ts`: `PublishedRun.source`, attribution = union per model source (`open-meteo`→`["open-meteo","ecmwf","noaa"]`, `grib`→`["ecmwf","noaa"]`). Labels for GRIB: "ECMWF IFS 0.25°", "GFS 0.25°" | all existing tests pass unchanged except the ones updated for the new `source`; `npm run ingest -- --dry-run --fixture …` byte-identical TCF to before |
| T3 | Python fetcher | new `scripts/grib/requirements.txt`, `scripts/grib/fetch.py` (CLI: `--model gfs|ecmwf` (repeatable) `--run YYYYMMDDHH` optional, `--skip-if-not-newer <ISO>` optional, `--out DIR`, `--probe`, `--workers 12`), `scripts/grib/idx.py` (parse GFS `.idx` incl. `N hour`/`D day` ranges and pick run-total APCP; parse ECMWF JSON lines), `scripts/grib/gfs.py`, `scripts/grib/ecmwf.py` (via `ecmwf-opendata` `Client(source="aws")`, fallback `"ecmwf"`), `scripts/grib/crop.py` (index crop from GRIB keys), `scripts/grib/test_idx.py` (pytest on recorded `.idx`/`.index` text saved by the probe run) | probe run logs every needed field found for both models; full run writes `meta.json` + `fields.f32` with all chunk-end hours present, `precip_acc` non-decreasing per cell (tolerance 0.05 mm), domain crop 39×31; exit 0 with "nothing to do" when not newer |
| T4 | TS GRIB point source | new `scripts/ingest/gribSource.ts`: read `meta.json`/`fields.f32`; de-accumulate; spread to hourly; snow mm→cm ×0.7; `freezingLevel()` at native hours + linear interpolation; 0.5° subsample; `runMeta` from `meta.json`. New `scripts/ingest/gribSource.test.ts` with a synthetic 2×3 grid fixture | tests cover: 3-h/6-h de-accumulation, 50/50 split at 144–168 h, negative-increment clamp and error, frzlvl interpolation, 0.5° subsample indices, missing hour → NaN → existing validation fails |
| T5 | CLI wiring | `cli.ts` (`--source openmeteo|grib` default openmeteo, `--grib-dir`), `index.ts`, `scripts/ingest/README.md` (GRIB section, env `BLOB_PREFIX`) | `npm run ingest -- --dry-run --source grib --grib-dir <fixture>` writes `runs/...` and manifest with `source:"grib"` under `--out` |
| T6 | Preview workflow | new `.github/workflows/ingest-grib-preview.yml`: triggers `push` to `feat/direct-grib-pipeline` with `paths: [".github/grib-preview-trigger"]` (touch that file to start a run) **and** `workflow_dispatch` (usable once a same-named file exists on `main`); job `if: github.ref != 'refs/heads/main'`; `environment: preview` (Option A) or `prod` (Option B); `timeout-minutes: 45`; steps: checkout → setup-python 3.12 (pip cache) → `pip install -r scripts/grib/requirements.txt` → `python -m eccodes selfcheck` → setup-node 22 + `npm ci` → read current preview run (`curl -fsS "$MANIFEST_URL" | jq`) → `python scripts/grib/fetch.py … --out "$RUNNER_TEMP/grib"` → `npm run ingest -- --source grib --grib-dir "$RUNNER_TEMP/grib"` with `BLOB_PREFIX=preview/grib/`, no `SITE_URL`/`REVALIDATE_SECRET` → upload `meta.json` files and logs as artefact (7 days) | first run publishes `preview/grib/manifest/latest.json` + 4 run files; production manifest `generatedAt` unchanged |
| T7 | Attribution in the UI | `src/components/About.tsx`, `src/components/MapView.tsx` (custom attribution), `src/i18n/dict.ts` (EN/AR keys from §8): render lines from `manifest.attribution` instead of the fixed three | preview About shows ECMWF/NOAA text + Open-Meteo for the popup; production text unchanged while its manifest lists `open-meteo` |
| T8 | Comparison tool | new `scripts/ingest/compare.ts`, `package.json` script `"compare": "tsx scripts/ingest/compare.ts"`, optional step in T6 workflow writing to `$GITHUB_STEP_SUMMARY` | produces the §6.2 tables for one model/run; exits 1 if headers differ |
| T9 | Validation campaign | — | §6.2 acceptance met on ≥ 4 runs incl. one snow case; results pasted into this doc |

Out of scope for Stage 1: changing `main`, production env vars or secrets, the cron, the point popup, the TCF format, 0.1° grids.

---

## 11. Top risks

| Risk | Impact | Mitigation |
|---|---|---|
| GFS snow derivation differs from Open-Meteo's (method not documented) | GFS snow layer and city outlooks change visibly | Compare CPOFP vs CSNOW variants in T8; the terrain-adjusted default layer depends only on precip + frzlvl, which should match well |
| Preview job writes or deletes production objects | Broken live site | Separate store (Option A) + guards T1, T0 |
| A branch-only workflow cannot be dispatched; `prod` env may block the branch | Cannot run Stage 1 | `push` trigger with a trigger file; `preview` environment |
| Field names/units differ from inventories read here (0.25° inventory unread; 50r1 changes) | Wrong or missing data | `--probe` run first; strict unit and accumulation checks in Python; fail closed (previous run stays live) |
| Download volume/time larger than estimated | Slow runs, minutes if repo goes private | Measure; 0p50 for d08-15; smarter poll schedule; `curl -I` early exit |
| GFSv17 (late 2027) changes paths and removes averaged categorical fields | Pipeline breaks on upgrade day | Paths in one config table; do not depend on averaged CSNOW; watch NWS SCNs |
| ECMWF portal limits / 12-run archive | Missed runs on long outages | Use AWS mirror; poll several times per cycle |
