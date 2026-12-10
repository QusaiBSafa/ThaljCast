# Direct pipeline, Stage 2: DWD ICON global and Canada GEM (GDPS)

Status: investigation (sections 0 to 9) plus an **implementation that has never touched the live hosts** (section 10),
branch `feat/direct-grib-pipeline`, 2026-12-10. Nothing here was run against the live hosts.
Builds on `docs/direct-pipeline-plan.md` (Stage 1, GFS + ECMWF, working on the preview).

**Evidence tags.** **VERIFIED** = read from an official source (URL given). **VERIFIED (2nd)** = read from a reliable
secondary source (Open-Meteo docs, a library's docs, a copy of an official document); treat as likely, confirm in the probe.
**ASSUMED** = not checked; the implementation must discover it at run time as described. "Repo" = read from this repository.

**Sandbox reachability (2026-12-10).** `curl https://opendata.dwd.de/` and `curl https://dd.weather.gc.ca/` both failed with
`CONNECT tunnel failed, response 403` (proxy refuses the hosts). WebFetch of `opendata.dwd.de` directory listings failed
(`client_error`); `www.dwd.de/EN/ourservices/...` is `robots_disallowed`; the DWD announcement page linked from Open-Meteo
needed an approval nobody answered. **No byte of ICON or GEM data was read.** Everything about file contents must be
confirmed by a probe run on GitHub Actions (tasks S2-1 and S2-6).

---

## 0. Summary

| | GEM (GDPS) | ICON global |
|---|---|---|
| Grid on the server | regular lat-lon 0.15° (2400 × 1201), lon 0→359.85 | **native icosahedral** (unstructured, ~13 km); regular lat-lon not offered for global |
| Our crop | bilinear to our 0.25° points (0.25 is not a multiple of 0.15) | box-mean of icosahedral cells around each 0.25° point, weights from CLAT/CLON |
| Files | one field per file, plain `.grib2`, no index | one field per file, `.grib2.bz2`, no index |
| Crop before download | no | no |
| Lead time / steps | 240 h; hourly to 84, 3-hourly to 240 | 180 h (00/12 UTC); hourly to 78, 3-hourly to 180 |
| Runs we use | 00, 12 | 00, 12 (06/18 only to 120 h) |
| Retention | ~30 days (dated tree) | ~24 h (2nd); maybe 48 h |
| Snow | native snowfall water equivalent reported (2nd); exact file name unknown | `SNOW_GSP + SNOW_CON` (accumulated, kg m⁻²) (2nd) |
| Freezing level | T/HGT at 1000/925/850/700 hPa (VERIFIED levels exist) → existing `freezingLevel()` | T/FI on pressure levels, or a direct `HZEROCL` (ASSUMED) |
| Layout stability | **moved on 2026-05-26** to `today/model_gdps/15km/` with new names (VERIFIED) | **DWD "feed migration" around 2026-11-30** (2nd); details unread |
| Est. download / run | ~1.5–3 GB (ASSUMED, ~550–900 files) | ~1–3 GB (ASSUMED, ~250–700 files) |
| Recommendation | **implement first** | second, after a probe confirms the post-migration layout |

---

## 1. What the pipeline needs per model (repo)

Python writes `meta.json` + `fields.f32` (`scripts/grib/output.py`), all on the fixed 0.25° domain grid (`crop.py`: lat 37.0→27.5,
lon 32.5→40.0, 39 × 31). Variables: `precip_acc`, `snow_acc` (mm water, accumulated from run start), `t1000/925/850/700` (°C),
`gh1000/925/850/700` (m). TS (`gribSource.ts`) de-accumulates, spreads to hourly, `snow_cm = snowWE_mm × 0.7`, derives `frzlvl`
with `freezingLevel()` at native hours, interpolates in time, builds chunks `d01-07` (0–168 h, 3 h, 0.25°) and `d08-15`
(168–360 h, 6 h, 0.5° subsample). Validation needs ≥ 95% finite cells per step. `engine.py` gives parallel download + serial
decode + identity checks (`expect(units, stepType, startStep, endStep, level...)`) + `check_accumulation()`. `net.py` only does
HEAD, text GET and `Range:` GETs that **must** return 206 (it refuses whole-file downloads on purpose).

New for Stage 2: neither model has an index file and both need whole-file downloads; GEM needs interpolation (not exact index
crop); ICON needs bz2 + unstructured-grid regridding; both end before 360 h (per-model chunk ranges).

---

## 2. Canada GEM / GDPS (MSC Datamart)

### 2.1 Layout

| Item | Value | Tag |
|---|---|---|
| Current URL | `https://dd.weather.gc.ca/today/model_gdps/15km/{HH}/{hhh}/` | VERIFIED ([GDPS Datamart readme](https://eccc-msc.github.io/open-data/msc-data/nwp_gdps/readme_gdps-datamart_en/)) |
| Old `model_gem_global/15km/grib2/lat_lon/...` + `CMC_glb_*` names | **removed**. GDPS spectrally nudged by an AI model became operational 2026-05-26 12 UTC; data moved to `model_gdps`, names changed from `CMC_glb*` to `YYYYMMDDTHHZ_MSC_GDPS*`, grid orientation changed from −180..180 to 0..360 | VERIFIED ([dd_info announcement](https://comm.collab.science.gc.ca/mailman3/hyperkitty/list/dd_info@comm.collab.science.gc.ca/thread/H5MYCHICS7CN4NW3VTM767KNXVAAXGPH/), [geomet-info confirmation](https://comm.collab.science.gc.ca/mailman3/hyperkitty/list/geomet-info@comm.collab.science.gc.ca/message/ARVYCBLLQPBHIFSXTURM3M3TREPXTXQK/)) |
| File name | `{YYYYMMDD}T{HH}Z_MSC_GDPS_{VAR}_{LVLTYPE-LVL}_LatLon0.15_PT{hhh}H.grib2`, e.g. `20250529T12Z_MSC_GDPS_GeopotentialHeight_IsbL-0350_LatLon0.15_PT018H.grib2` | VERIFIED (readme) |
| Grid | ni 2400, nj 1201, 0.15°, lon 0→359.85 | VERIFIED (readme). First point / scan direction ASSUMED → read from keys (`crop.grid_from_keys` already does) |
| Runs | 00, 12 UTC | VERIFIED (readme) |
| Hours | 000, 001 … 084, then 087, 090 … 240 | VERIFIED (readme) |
| Dated tree + retention | `https://dd.weather.gc.ca/YYYYMMDD/WXO-DD/...`, **30-day** retention; `/today/` points to the current day | VERIFIED ([Datamart readme](https://eccc-msc.github.io/open-data/msc-datamart/readme_en)). Whether `YYYYMMDD` is the run date or the arrival date (12 UTC run files after midnight) ASSUMED unknown → use the dated path of the run date, fall back to the next day's |
| Mirror | HPFX `http://hpfx.collab.science.gc.ca` (same dated tree, 30 days) | VERIFIED (Datamart readme). Use as 5xx fallback like the ECMWF second root |
| Pressure levels | 33 levels incl. 1000, 925, 850, 700; TMP and HGT available on them | VERIFIED (readme). Level token in names, e.g. `IsbL-0850` (pattern from example) |
| Variable tokens for precip / snow / temperature | **unknown** in the new nomenclature (readme lists no table; only `GeopotentialHeight`, `SoilTemp` appear in examples) | ASSUMED. Runtime: probe lists **one** directory (`.../00/024/`) and prints every file name; then names are fixed in a table in `gem.py` |
| Native snowfall | Open-Meteo lists "precipitation, convective precipitation, and snowfall water equivalent" as native GEM fields, converts 0.7 cm/mm | VERIFIED (2nd) ([Open-Meteo GEM](https://open-meteo.com/en/docs/gem-api)) |
| 0 °C isotherm field | not mentioned anywhere read | ASSUMED absent → use T/HGT like Stage 1 |
| Accumulation / units | precip accumulated from run start, kg m⁻² | ASSUMED → `expect(units={"kg m**-2",...}, step_type="accum", start_h=0, end_h=h)` fails closed |
| Publication delay | not documented | ASSUMED ~4–6 h. Runtime: HEAD the `PT240H` precip file; `Last-Modified` → `availableAt` |
| Byte ranges / index | no index files; one message per file | VERIFIED (one field per file in nomenclature); `Range:` support irrelevant |
| Usage policy | ≥ 86,400 requests/day "may be subject to having access limited"; "Do not request directory listings to assess the availability of new data" (use AMQPS); 500+ AMQP connections limited | VERIFIED ([usage policy](https://eccc-msc.github.io/open-data/usage-policy/readme_en/)) |
| Licence | "Environment and Climate Change Canada Data Services End-use Licence"; commercial use allowed; modification allowed; must not suggest official status or endorsement | VERIFIED ([licence](https://eccc-msc.github.io/open-data/licence/readme_en/)) |
| Attribution | "Data Source: Environment and Climate Change Canada" (or "Contains information licenced under the Data Server End-use Licence of Environment and Climate Change Canada"), link to the licence where possible | VERIFIED (licence page) |

### 2.2 Parameter mapping (GEM)

| Output var | GEM source | Conversion | Tag |
|---|---|---|---|
| `precip_acc` | accumulated total precipitation, `Sfc`, every 3 h to 240 | kg m⁻² = mm | name ASSUMED (probe) |
| `snow_acc` | **option A**: native snowfall water-equivalent accumulation (if probe finds it). **B**: precip × frozen fraction from a precip-type / snow-rate field (if found). **C**: temperature-based: per 3-h increment, snow if wet-bulb proxy cold (e.g. `frzlvl − 300 m` below model orography or T850 ≤ −3 °C), else rain | A: kg m⁻² → mm; ×0.7 in TS | ASSUMED; choose in S2-3 after probe |
| `t*`, `gh*` | TMP, HGT `IsbL-1000/0925/0850/0700` | K→°C; gpm→m | levels VERIFIED, units ASSUMED |

Hours: precip/snow at 3, 6 … 240 (80 hours; hourly files to 84 are not needed for 3-h chunks). T/HGT at chunk-end hours
3…168 by 3 and 174…240 by 6 (68 hours).

---

## 3. DWD ICON global (opendata.dwd.de)

### 3.1 Layout

| Item | Value | Tag |
|---|---|---|
| Root | `https://opendata.dwd.de/weather/nwp/icon/grib/{HH}/{param}/` (lower-case param folder) | VERIFIED (2nd) (NOAA CPC [wgrib2 ICON note](https://ftp.cpc.ncep.noaa.gov/tools/wgrib2/_README.ICON.DWD), MPI [ICON wiki](https://code.mpimet.mpg.de/projects/iconpublic/wiki/Data_services)); **may have changed in the 2026 feed migration** |
| Single-level name | `icon_global_icosahedral_single-level_YYYYMMDDHH_FFF_T_2M.grib2.bz2` | VERIFIED (2nd) (CPC note) |
| Pressure-level name | `icon_global_icosahedral_pressure-level_YYYYMMDDHH_FFF_{LEV}_{PARAM}.grib2.bz2` | ASSUMED (pattern by analogy) |
| Grid files | `.../00/clat/icon_global_icosahedral_time-invariant_YYYYMMDDHH_CLAT.grib2.bz2` and `.../clon/..._CLON...` (cell-centre lat/lon) | VERIFIED (2nd) (CPC note) |
| Grid | native icosahedral (triangular), ~13 km; regular lat-lon is **not** offered for the global model on open data | VERIFIED (2nd) ([OCF dataset card](https://huggingface.co/datasets/openclimatefix/dwd-icon-global), [pycontrails](https://py.contrails.org/notebooks/ICON.html): "retrieved on the model's native icosahedral grid and remapped after retrieval") |
| **2026 feed migration** | Open-Meteo: "On 30 November 2026, dwd_icon_global, dwd_icon_eu and dwd_icon_d2 switched from regular latitude-longitude grids to native ICON grids … following DWD's feed migration", announcement `https://www.dwd.de/DE/leistungen/opendata/neuigkeiten/opendata_september2026_1.html` | VERIFIED (2nd) ([Open-Meteo DWD](https://open-meteo.com/en/docs/dwd-api)). Announcement **not read** (approval). New paths / compression / naming / regular-grid removal for EU: **unknown** |
| Runs, lead time | 00/06/12/18 UTC; 00/12 to 180 h, 06/18 to 120 h; hourly to 78 h, 3-hourly after | VERIFIED (2nd) (pycontrails, Open-Meteo "7.5 days") |
| Retention | raw files deleted after ~24 h (OCF); MPI wiki says 48 h | VERIFIED (2nd), conflicting → treat as 24 h |
| Compression / index | one parameter per hour per file, bz2; no index; byte ranges useless inside bz2 | VERIFIED (2nd) (CPC note, [DWDWeatherTools](https://github.com/ie3-institute/DWDWeatherTools)) |
| Precip / snow params | `TOT_PREC`, `SNOW_GSP` (grid-scale snow), `SNOW_CON` (convective snow), all "akkumuliert", kg m⁻²; `SNOWLMT` (snow line, m ASL) | VERIFIED for the DWD ICON-DREAM reanalysis tables ([ParameterTabellen](https://opendata.dwd.de:443/climate_environment/REA/ParameterTabellen.pdf), DWD domain); presence in the operational global open-data feed ASSUMED |
| Freezing level | `HZEROCL` (height of 0 °C level) ASSUMED present; else `T` + `FI` (geopotential, m² s⁻²) on pressure levels | ASSUMED |
| Accumulation | from run start (ICON convention) | ASSUMED → `expect(step_type="accum", start_h=0)` |
| Publication delay | not documented | ASSUMED ~3–4 h. Runtime: HEAD the last needed file (`_180_TOT_PREC`) |
| IP logging / newsletter | IPs kept ≤ 7 days; change newsletter via RSS `https://www.dwd.de/SiteGlobals/Functions/RSSFeed/DE/opendata/opendata_lsb.xml` | VERIFIED ([README.txt](https://opendata.dwd.de/README.txt)) |
| Licence | terms of use `https://www.dwd.de/EN/service/copyright/copyright_node.html` (from README.txt). Geodata under GeoNutzV, CC BY-like; CDC climate area is CC BY 4.0 | README link VERIFIED; GeoNutzV for NWP VERIFIED (2nd) ([dwd-cli licence summary](https://raw.githubusercontent.com/maschinenlesbar-org/dwd-cli/HEAD/DATA_LICENSE.md)); CC BY 4.0 for CDC VERIFIED ([CDC terms](https://opendata.dwd.de:443/climate_environment/CDC/Terms_of_use.pdf)) |
| Attribution | source "Deutscher Wetterdienst"; for changed data, GeoNutzV alteration note, DWD's examples: "Data basis: Deutscher Wetterdienst, gridded data reproduced graphically", "… averaged over individual values" | VERIFIED (DWD copyright page, read via search snippet only: [copyright_en](https://beobachtungen.dwd.de/dwd_cas/copyright_en)) |

### 3.2 ICON-EU for the Levant?

ICON-EU element packages are "restricted to 23.5°W–45.0°E, 29.5°N–70.5°N", output 0.0625°, to 120 h — VERIFIED (2nd) (copy
of a DWD product sheet on [Scribd](https://www.scribd.com/document/585512601/DWD-forecast-data)). Our domain reaches 27.5°N,
so ICON-EU **misses 27.5–29.5°N** (Aqaba, Wadi Rum, south Jordan, Sinai/Negev south) and ends at day 5. Not suitable as a full
model; at most a later high-resolution overlay. After the 2026 migration it may also be native-grid only (Open-Meteo note).

### 3.3 Regridding (ICON)

1. Download CLAT and CLON once per run (time-invariant; ~a few MB each ASSUMED), bz2-decompress, decode with ecCodes
   (`gridType` `unstructured_grid`, values in degrees ASSUMED; check `units`; convert if radians).
2. Select cells with lat ∈ [27.25, 37.25], lon ∈ [32.25, 40.25] (a few thousand of 2.9 M ASSUMED).
3. For each 0.25° target point: mean of cells whose centres fall in the ±0.125° box (≈4–6 cells at 13 km), nearest cell if none.
   Box mean is area-representative like a 0.25° cell; same weights for every field. Store `(target_index, cell_indices)` arrays.
4. For each data message: check `numberOfDataPoints` equals CLAT's and `uuidOfHGrid` matches (ASSUMED keys exist), then
   `values[cell_indices]` → means. No CDO and no DWD weight files needed (DWD's CDO route needs grid-description and weight files
   from `opendata.dwd.de/weather/lib/cdo/`, ASSUMED path; avoid).

Pure numpy, ~50 lines; testable with a synthetic "unstructured" grid (random cell centres).

---

## 4. Snow derivation and expected quality

| Model | Method | Quality / risk |
|---|---|---|
| ECMWF (Stage 1) | native `sf` | reference |
| GFS (Stage 1) | ΔAPCP × CPOFP | estimate; works |
| **ICON** | `Δ(SNOW_GSP + SNOW_CON)` mm WE, accumulated | **Good**: model microphysics output, same idea as ECMWF `sf`. Check `snow ≤ precip + 0.1 mm` per step (log violations); packing noise tolerance like ECMWF (0.25 mm) |
| **GEM** | A) native snowfall WE if the probe finds it → as good as ICON. B) precip × frozen fraction from a precip-type/rate field → like GFS. C) temperature-based from our own `frzlvl` → crude; double-counts the app's terrain logic | A expected (Open-Meteo says native); decide after probe |

`frzlvl` for both: existing `freezingLevel()` from T/height at 1000/925/850/700 hPa (identical method across all four models,
which is what makes the terrain-adjusted snow layer comparable). For ICON, log `HZEROCL` beside it if present (diagnostic only,
like GFS `HGT:0C isotherm`). ICON `FI` must be divided by 9.80665 to get metres.

---

## 5. Code reuse and new code

| Piece | Reuse | Change / new |
|---|---|---|
| `net.py` | retries, stats, HEAD with `Last-Modified` | add `get_file(url, max_bytes)` (plain GET, 200, size cap, stream to memory) |
| `engine.py` | `run_jobs`, `expect`, `check_accumulation`, `require_finite`, `RunData` | `Job` gets `fetch` + `decode` callables (default = range GET + `decode.decode`) so whole-file + bz2 + regrid jobs plug in |
| `decode.py` | key extraction, integrity checks | split into `decode_raw(buf) -> (values, keys)` and crop/regrid step; accept `unstructured_grid` |
| `crop.py` | exact crop (GFS/ECMWF) | new `regrid.py`: `bilinear_to_domain(values, GridInfo)` (GEM), `IconBoxMean` (ICON) |
| `idx.py` | — | not used (no index files) |
| `gfs.py`/`ecmwf_open.py` | pattern | new `gem.py`, `icon.py` (URL table, hour tables, `find_complete_run`, `plan_jobs`, `assemble`) |
| `probe.py` | report format | `probe_gem` (one directory listing, HEAD every needed file → exact bytes, decode one of each), `probe_icon` (same + CLAT/CLON, bz2) |
| `fetch.py` | CLI | `MODELS` → registry dict; `--model icon|gem` |
| `output.py` | unchanged (same grid, same vars) | `notes` gets `grid_method` |
| bz2 | Python stdlib `bz2.decompress` | decompress in the download thread (CPU, releases GIL in C) |

**Download size, time (all ASSUMED; probe S2-1/S2-6 measures with HEAD `Content-Length` before any full download).**

| Model | Files per run (00/12) | Avg file (global field) | Volume | Wall time (8 parallel) |
|---|---|---|---|---|
| GEM | precip 80 + snow 80 (opt. A) + T/HGT 8 × 68 = 544 → **~700** (+80 if a second snow/type field) | 2–4 MB (2.88 M points, GRIB2 packed) | **~1.5–3 GB** | download 3–8 min (transatlantic), decode ~0.2 s × 700 ≈ 2–3 min |
| ICON | precip+2 snow × 60 = 180 + T/FI 8 × 60 = 480 → **~660** (or ~240 with `HZEROCL` instead of PL) | 2–5 MB bz2 (2.95 M cells) | **~1–3 GB** (0.5–1 GB with HZEROCL) | download 3–8 min, bunzip2+decode ~0.4 s × 660 ≈ 4–5 min |

Polite parallelism: **4–8** connections per host. GEM ~700 requests/run × 2 runs ≈ 1,400/day ≪ 86,400 (policy). Never poll
directory listings for new runs (policy): HEAD one known final file. DWD has no published limit read here: 4–8.

Actions minutes: public repo → free (Stage 1 plan §5, VERIFIED). Estimate per new run: GEM 8–15 min, ICON 8–15 min; with
2 runs/day each ≈ 60 min/day extra (≈ 1,800 min/month) — would exceed the 2,000-min private budget together with GFS/ECMWF;
irrelevant while public. Run each model in **its own job** (parallel, isolated failures, separate timeouts 30 min).

Failure modes:

| Failure | Model | Handling |
|---|---|---|
| Run partly published | both | HEAD final file + all-files-present check before download; else "not complete" |
| Retention gone (~24 h) | ICON | only fetch runs < 20 h old; missing file mid-run = fail, keep previous run live |
| 5xx / timeouts | both | `net.py` retries; GEM: fall back to HPFX root; ICON: no mirror (log, retry next poll) |
| Layout/name change (happened in 2026 for both!) | both | names in one table per module; probe in every workflow run; fail closed |
| Wrong grid (orientation, cell count) | both | grid keys checked per message; `uuidOfHGrid` for ICON |
| Memory | both | one global field ≈ 12 MB float32; ≤ 3 × workers messages in flight → < 0.5 GB |

---

## 6. App / manifest impact (repo)

`ModelId = "ecmwf" | "gfs"` (`src/lib/manifest.ts`) is used as a closed set in many places. Minimal change: widen to
`"ecmwf" | "gfs" | "icon" | "gem"`, add one registry `src/lib/models.ts`:
`MODELS: { id, order, labelKey, shortLabel, attribution, openMeteoModel? }[]` and `isModelId()`, then replace every literal list.

| File | Hard-coded today | Minimal change |
|---|---|---|
| `src/lib/manifest.ts` | `ModelId` union | widen; schema stays 1 (`models` is already a partial record) |
| `src/lib/models.ts` (new) | — | registry + `MODEL_ORDER`, `isModelId` |
| `src/components/Forecast.tsx` | `q.get("m") === "gfs"`; `["ecmwf","gfs"]` loops (fresh, fallback list); `model.ecmwf/gfs` ternaries | `isModelId(q.get("m"))`; iterate `MODEL_ORDER`; `t(lang, modelKey(id))` |
| `src/components/TopBar.tsx` | ternary label; one segmented control for all models; stacked freshness rows | label via registry; see UI below |
| `src/app/[lang]/snow/[city]/page.tsx` | `m.model === "ecmwf" ? "ECMWF" : "GFS"` | registry `shortLabel`; agreement line |
| `src/lib/cityOutlook.ts` | `["ecmwf","gfs"]` loop | `MODEL_ORDER` |
| `src/data/point.ts` | `OPEN_METEO_MODEL: Record<ModelId,string>` | `Partial`; ICON → Open-Meteo `icon_global`, GEM → `gem_global` (model ids ASSUMED; check Open-Meteo docs) or fall back to the ECMWF popup |
| `src/components/PointPopup.tsx`, `src/data/store.ts` | type only | none (store already iterates manifest keys) |
| `src/lib/analytics.ts` | `"ecmwf" \| "gfs"` | `ModelId` |
| `src/lib/attribution.ts` (+ test) | flags `ecmwf`, `noaa` | add `dwd`, `eccc`; `mapAttribution` → "ECMWF · NOAA GFS · DWD ICON · ECCC GEM (modified)" |
| `src/components/About.tsx` (+ test) | renders ECMWF/NOAA direct lines | render DWD/ECCC lines when flagged |
| `src/i18n/dict.ts` | `model.ecmwf`, `model.gfs`, `attrib.*` | keys below |
| `src/components/seoText.ts` | "two global weather models" (EN/AR) | "four" / list names (owner wording) |
| `scripts/ingest/manifestBuild.ts` | attribution per **source** (`grib → ["ecmwf","noaa"]`) | attribution per **model** for grib: ecmwf→`ecmwf`, gfs→`noaa`, icon→`dwd`, gem→`eccc`; order `open-meteo, ecmwf, noaa, dwd, eccc` |
| `scripts/ingest/gribSource.ts` | `GRIB_LABELS`, `nativePrecipHours`, `requiredLevelHours`, `interpolatedLevelHours` (gfs/ecmwf ternaries), `MAX_HOUR` | per-model table `{label, precipHours, levelHours, maxHour}`; labels "DWD ICON 13 km", "GEM 15 km (GDPS)" |
| `scripts/ingest/build.ts` / `pipeline.ts` | fixed `CHUNKS` to 360 h | per-model chunk list clipped at `maxHour`: ICON `d01-07` + `d08-15` (168,180]; GEM `d01-07` + (168,240]. Store/UI already read `fromHour/toHour` from the manifest |
| `scripts/ingest/runs.ts` | `ALL_MODELS` | from registry |
| `scripts/ingest/cli.ts`, `compare.ts`, `gribFixture.ts` | `m !== "ecmwf" && m !== "gfs"`, defaults | `isModelId`; `compare.ts`'s ecmwf branch stays; ICON/GEM have no production counterpart → compare against Open-Meteo points (S2-9) |
| `scripts/ingest/openmeteo.ts` | `Record<ModelId, ModelDef>` | type it with `OpenMeteoModelId = "ecmwf" \| "gfs"` (production path unchanged) |
| `scripts/make-demo.ts` | demo models | optional; demo can stay 2 models |
| `.github/workflows/ingest-grib-preview.yml` | `for m in gfs ecmwf` (skip args, compare) | loop over all four; one matrix job per model for fetch |
| tests | `About.test.ts`, `attribution.test.ts`, `manifestBuild.test.ts`, `gribSource.test.ts`, `compare.test.ts`, `pipeline.test.ts` | extend fixtures with icon/gem |

### 6.1 UI on a phone (3–4 models)

- **Model switch, not compare, stays the main interaction.** Desktop: the segmented control with 4 short labels (ECMWF, GFS,
  ICON, GEM) fits. Phone (< 700 px): replace the segment with one pill showing the active model ("ECMWF ▾") that opens a small
  bottom sheet listing the models with run time and freshness dot. Swipe-free, one tap to switch.
- **Freshness:** the pill shows only the active model's age; the full per-model list moves into the sheet / About.
- **Agreement instead of compare view:** on city pages and in the point popup, one line "3 of 4 models expect snow on Fri"
  plus per-model tables collapsed by default (`<details>`). A side-by-side map compare is out of scope.
- **Timeline:** models end at 180/240/360 h. When the active model has no step at the selected time, snap to its last step
  and show "ICON ends on {date}" (new string).
- URL `?m=icon|gem` supported; unknown values fall back to ECMWF.

### 6.2 Strings (EN / AR)

| Key | EN | AR |
|---|---|---|
| `model.icon` | ICON | ICON |
| `model.gem` | GEM | GEM |
| `model.icon.long` | German model DWD ICON | النموذج الألماني ICON (DWD) |
| `model.gem.long` | Canadian model GEM | النموذج الكندي GEM |
| `model.pick` | Choose model | اختر النموذج |
| `model.ends` | {model} forecast ends on {date} | تنتهي توقعات {model} في {date} |
| `agree.snow` | {n} of {total} models expect snow | {n} من {total} نماذج تتوقع الثلج |
| `attrib.dwd.direct` | DWD ICON: Data basis: Deutscher Wetterdienst (DWD), regridded to 0.25°, summed into 3- and 6-hour steps, snow converted to cm, freezing level derived. | ICON: مصدر البيانات: هيئة الأرصاد الجوية الألمانية (Deutscher Wetterdienst)، مع إعادة توزيعها على شبكة 0.25° وجمعها في فترات 3 و6 ساعات وتحويل الثلج إلى سم واشتقاق مستوى التجمد. |
| `attrib.eccc.direct` | GEM: Data Source: Environment and Climate Change Canada, licensed under the ECCC Data Server End-use Licence. Modified by ThaljCast (interpolated to 0.25°, summed into steps, snow and freezing level derived). ECCC does not endorse ThaljCast. | GEM: مصدر البيانات: وزارة البيئة وتغير المناخ الكندية (Environment and Climate Change Canada)، بموجب ترخيص الاستخدام النهائي لخوادم بياناتها. عدّلها ThaljCast (استيفاء إلى 0.25° وجمع وتقدير الثلج ومستوى التجمد). لا تؤيد الوزارة ThaljCast. |

Arabic strings: a native speaker should review.

---

## 7. Staged task list (implementation agent)

Order: **GEM first** (regular grid, verified current layout, 30-day retention, longer lead, no bz2), then ICON. Every task
keeps GFS/ECMWF output byte-identical (existing tests must pass unchanged).

| ID | Task | Files | Acceptance / tests |
|---|---|---|---|
| S2-0 | Model registry, widen `ModelId`, remove literal lists (no new data yet) | `src/lib/models.ts` (new), all files in §6 table | `npm test` green; UI unchanged with a 2-model manifest; a fixture manifest with 4 models renders 4 options; `?m=gem` works |
| S2-1 | **GEM probe** (writes no run files) | `scripts/grib/gem.py` (URL builder only), `probe.py` `probe_gem`, `fetch.py` `--model gem --probe`, workflow probe step | On Actions: prints run found + `Last-Modified` delay; **one** listing of `today/model_gdps/15km/00/024/` (all names saved as artefact); HEAD of every needed file → total bytes; decode one precip, snow-candidate, TMP, HGT: units, stepType, start/endStep, grid keys, value range; also HEAD HPFX equivalent. Job summary table |
| S2-2 | Engine generalisation | `engine.py` (`Job.fetch`, `Job.decode`), `net.py` `get_file`, `decode.py` `decode_raw`, `regrid.py` `bilinear_to_domain` | pytest: bilinear on a synthetic 0.15° 0..360 grid reproduces a linear field exactly at all 39×31 points; north-up and south-up scans; `get_file` size cap and non-200 errors with a fake HTTP; GFS/ECMWF tests unchanged |
| S2-3 | GEM fetcher | `gem.py` (`find_complete_run` via HEAD of `PT240H`, `plan_jobs`, `assemble`), `synthetic.py` GEM messages, `test_gem.py` | offline: synthetic GRIB files → `meta.json` with `precip_acc`/`snow_acc` 3…240 by 3, t/gh at 68 hours; accumulation check; wrong units → `DataError`; missing hour → error. Snow option (A/B/C) chosen from S2-1 output and written in this doc |
| S2-4 | Per-model hours/chunks in TS | `gribSource.ts` table, `build.ts`/`pipeline.ts` per-model chunk list, `manifestBuild.ts` attribution per model | vitest: GEM fixture → chunks (0,168] 3 h and (168,240] 6 h; validation passes; manifest `attribution` contains `eccc`; ECMWF/GFS outputs byte-identical |
| S2-5 | GEM in preview workflow + UI attribution | workflow matrix job `fetch-gem`; `attribution.ts`, `About.tsx`, `dict.ts` | preview manifest has `models.gem`; About shows ECCC line; production manifest untouched |
| S2-6 | **ICON probe** | `icon.py` (URLs), `probe.py` `probe_icon` | On Actions: report actual root/paths after the Nov 2026 migration (try `weather/nwp/icon/grib/{HH}/{param}/`; if 404, list `weather/nwp/` once and print it); file names, compression, HEAD sizes, CLAT/CLON presence, `gridType`, `numberOfDataPoints`, `uuidOfHGrid`, presence of `tot_prec`, `snow_gsp`, `snow_con`, `hzerocl`, `t`/`fi` levels; publication delay; oldest run still present (retention) |
| S2-7 | ICON regridder | `regrid.py` `IconBoxMean`, tests with synthetic unstructured grid | pytest: constant field → constant; known cells → known means; empty box → nearest; grid-uuid mismatch → error |
| S2-8 | ICON fetcher + TS table | `icon.py`, `synthetic.py`, `test_icon.py`, `gribSource.ts` entry (maxHour 180) | offline bz2 synthetic fixture end-to-end; `snow_acc ≤ precip_acc + tol` logged; chunks (0,168] + (168,180] |
| S2-9 | Sanity comparison for new models | `compare.ts` mode `--vs-openmeteo` (point series at §6.2 cities of the Stage 1 plan) | job summary table; tolerance report only (no production counterpart) |
| S2-10 | Phone UI | `TopBar.tsx` model sheet, freshness per active model, `model.ends` snap, city page agreement line | Playwright/vitest: 4 models on 375 px width without overflow; keyboard/ARIA radiogroup preserved |

Probe-first rule: S2-1 before S2-3, S2-6 before S2-7/8. Names marked ASSUMED in §2–3 must be replaced by probe output in this
doc before the fetcher task starts.

---

## 8. Owner decisions

1. Add both models, or GEM only for now (ICON depends on the just-changed DWD feed and a 24 h retention window)?
2. GEM snow if no native snowfall file exists: accept a temperature/precip-type estimate (like GFS), or hide GEM from the
   snow layer?
3. UI: model sheet on phones (recommended) vs keeping a 4-way segment; whether to add the "n of 4 models" agreement line.
4. Attribution texts (§6.2) and wording for DWD under GeoNutzV; confirm ECCC "does not endorse" line.
5. Poll schedule: two more models add ~4 runs/day; acceptable Actions time (free while public).
6. Production rollout stays out of scope until GFS/ECMWF Stage 1 is promoted.

---

## 10. Implementation status (written after the code, still nothing verified against real files)

Owner decisions: both models now, preview only; a model with no native snowfall field is **hidden from the snow layer**
(rain only), its snow is never estimated; phone UI = model picker sheet; the two-row freshness pill keeps working.

| Task | State | Where |
|---|---|---|
| S2-0 registry | done | `src/lib/models.ts` (`MODELS`, `MODEL_ORDER`, `isModelId`, `modelSupportsLayer`, `pickActiveModel`, `modelsForLayer`) |
| S2-1 GEM probe | done, unrun | `scripts/grib/probe_nwp.py`, `fetch.py --probe --model gem` |
| S2-2 engine | done (synthetic tests) | `engine.py` hooks, `net.get_file`, `decode.decode_raw`, `regrid.py` |
| S2-3 GEM fetcher | done, discovery at run time, unrun | `scripts/grib/gem.py` (`NAME_OVERRIDES` pins names after the first probe) |
| S2-4 TS per model | done | `gribSource.ts` schedules, `build.ts` `chunksFor`, `manifestBuild.ts` attribution per model, `pipeline.ts` |
| S2-5 workflow + UI | done | workflow optional steps, `TopBar` picker, About credits, `dict.ts` |
| S2-6 ICON probe | done, unrun | `probe_nwp.py` `probe_icon` |
| S2-7 ICON grid | done (synthetic grids) | `regrid.IconBoxMean` |
| S2-8 ICON fetcher | done, discovery at run time, unrun | `scripts/grib/icon.py` |

**Snow capability.** `meta.json` carries `layers` (`["snow","rain"]`, or `["rain"]` when discovery finds no native snowfall
field). Rain-only runs have no `snow_acc`, their TCF chunks have no `snow` variable, and the manifest entry gets
`"layers": ["rain"]` (written only when a layer is missing, so GFS, ECMWF and Open-Meteo manifests are byte-identical to
before). The UI hides such a model from the snow layer (segmented control and phone sheet; the sheet says why), keeps the
user's choice as a preference and returns to it when the layer is switched back, and city pages skip it.
Tests: `src/lib/models.test.ts`, `src/data/store.test.ts`, `src/components/TopBar.test.ts`, `scripts/ingest/gribNwp.test.ts`.

**Failure isolation.** `fetch.py` exit codes: 0 ok, 1 gfs or ecmwf failed, 2 bad usage, **3 only gem or icon failed**
(everything that succeeded is on disk, `fetch-status.json` says what happened). `npm run ingest` uses the same 1 / 3. The
workflow runs gem and icon in their own steps (probe, fetch) that cannot fail the job; the publish step treats exit 3 as a
warning. The job summary lists exit codes and the end of each failed log.

**Choices that need the owner or the first probe**
- "Rain" for a rain-only model is **all precipitation** (it cannot split snow out), so wet snow shows as rain there.
- The SEO and FAQ copy still says "two global weather models": production still serves two. Update when the preview is promoted.
- Open-Meteo has no confirmed GEM global id, so the GEM popup shows model grid values. `dwd_icon_global` is named on Open-Meteo's DWD page but its snowfall and freezing-level variables for it are unconfirmed.
- The "N of 4 models agree" line (section 6.1) is not built; it was not part of the decision.
- Accumulation tolerance for GEM/ICON is 0.25 mm per step (from ECMWF's observed 0.06 mm packing noise); snow may exceed precipitation by at most 0.5 mm. Both unverified for these models.
- MSC's usage policy on directory listings, and the first poll schedule / Actions minutes for four models, are open.
- Arabic strings (`model.*`, `attrib.dwd.direct`, `attrib.eccc.direct`) need a native reviewer.

