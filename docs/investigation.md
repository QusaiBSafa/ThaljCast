# ThaljCast: investigation

Date of research: 7 December 2026. Every claim below links to the page it came from. Anything I could not check against a current source is marked **[unverified]**. The sandbox I worked in could not reach `api.open-meteo.com` (the outbound proxy refused it), so I could not run live API calls. Every Open-Meteo fact comes from its documentation, not from a test call. Milestone M1 in `plan.md` starts with a one-hour "API truth check" for this reason.

---

## 1. Summary of decisions

| Topic | Decision | Runner-up | Main reason |
|---|---|---|---|
| First data source | Open-Meteo, **GFS 0.25° (`gfs025`) and ECMWF IFS 0.25° (`ecmwf_ifs025`)**, sampled exactly on each model's native 0.25° grid | ECMWF IFS 9 km via Open-Meteo, sampled at 0.1° | We stay inside the 10,000 calls/day limit, and sampling on native grid points avoids aliasing |
| Grid budget | **1,209 points at 0.25° for days 1–7, and 320 points at 0.5° for days 8–15**, per run. ECMWF 00z/12z and GFS 00z/12z, about 6,600 calls/day | Every GFS run (00/06/12/18) at a smaller domain | Leaves about 35% headroom under the free cap. The coarser grid after day 7 matches the real loss of skill |
| Pipeline host | **GitHub Actions** cron every 30 min, which polls "is there a new run?" and exits in seconds if not | Vercel Cron (Hobby allows only once a day) | Vercel Hobby crons cannot run more than once per day |
| Storage | **Vercel Blob**: 2 immutable data files per model run plus 1 `latest.json` manifest | GitHub Pages or Cloudflare R2 if Blob quotas bite | Hobby Blob gives only **2,000 write ops/month**, so files per run must be very few |
| Data format | Our own gzip-compressed binary grid ("TCF"): uint16 quantised fields plus a small JSON header | PNG-packed fields | Tiny, fast to decode with native `DecompressionStream`, and source-agnostic, so a GRIB pipeline can produce the same files |
| Map library | **MapLibre GL JS** | deck.gl on top of MapLibre (for later) | Free (BSD), WebGL, handles pinch/rotate, RTL label plugin, custom WebGL layers for our overlay |
| Basemap tiles | **OpenFreeMap** public instance | Protomaps PMTiles file self-hosted (a regional extract) | No keys, no request limits, attribution handled by MapLibre |
| How snow is drawn | **Smooth filled contour bands with a soft outline at the "any snow" edge**. Days 8–15 fall back to 2 classes plus a dashed outline | Soft heat layer | Readable legend, honest steps, works in grayscale, scales from phone to desktop |
| Elevation | **Terrain-adjusted snow**: model precipitation is split into snow or rain per ~2 km pixel by comparing a DEM against the model snow line (freezing level minus about 300 m) | Show raw model snow only | A 25 km grid puts Hebron's ridge and the Dead Sea in the same cell. Without this the app is wrong exactly where users live |
| Point popup | Browser calls Open-Meteo **directly** for the tapped point (ECMWF 9 km plus GFS 0.11°, elevation-downscaled) | Read from our grid | Best accuracy at the point. Load is spread over users' own IPs rather than our pipeline quota |

---

## 2. Open-Meteo (first data source)

### 2.1 Free tier limits and terms
- Limits: "Less than 10'000 API calls per day, 5'000 per hour and 600 per minute." Use must be non-commercial, and data is CC-BY 4.0. Source: [Open-Meteo terms](https://open-meteo.com/en/terms).
- Weighting: "API queries that involve more than 10 weather variables or more than 7 days of data are considered more than just one API call … 15 weather variables count as 1.5 API calls, while 4 weeks of weather data count as 3.0 API calls." Source: [Open-Meteo pricing FAQ](https://open-meteo.com/en/pricing).
  - The exact time-weight formula for 15 days is **[unverified]**. From the 4-weeks-equals-3.0 example I assume **about 1.0 for ≤7 days and about 1.3–2.0 for 8–16 days**. The API docs page prints "This API call is equivalent to X calls" for any query you build. M1 must read that number for our exact query.
- Multi-location: up to **1,000 locations per request**, and each location still counts as a call ("effectively replicates the process of making multiple API calls in a loop"). Source: [Open-Meteo blog, multiple locations](https://openmeteo.substack.com/p/weather-data-for-multiple-locations).
- The limit is counted **per IP** (see [discussion #853](https://github.com/open-meteo/open-meteo/discussions/853)). **Risk:** GitHub-hosted runners share IP pools with other users, so we may hit 429s caused by other people's usage. Mitigation: retry with backoff. A longer-term fallback is the Open-Meteo database mirror on AWS (section 2.5).

### 2.2 Variables we need, per model

| Need | GFS (`gfs025` / `gfs013`) | ECMWF (`ecmwf_ifs025`, `ecmwf_ifs`, `ecmwf_aifs025_single`) |
|---|---|---|
| Total precipitation (mm, preceding-hour sum) | `precipitation`, yes | `precipitation`, yes |
| Rain | `rain` = total minus snow water-equivalent minus showers | same derivation |
| Snowfall (cm) | `snowfall`, defined as water-equivalent × 7 (10 mm = 7 cm) | `snowfall`, derived from native snowfall water-equivalent at 0.7 cm per mm |
| Freezing level (m above sea level) | `freezing_level_height`: available in **GFS025**, not GFS013 | **Not listed** on the ECMWF page. It can be derived from pressure-level temperature plus geopotential, which is only available from the 0.25° open-data models |
| Snowfall height / snow line | Not offered (only NBM over the US) | Not offered |
| Snow depth | `snow_depth` (GFS013) | Snow depth water equivalent only |

Sources: [GFS API docs](https://open-meteo.com/en/docs/gfs-api), [ECMWF API docs](https://open-meteo.com/en/docs/ecmwf-api), [Forecast API docs](https://open-meteo.com/en/docs).
On ECMWF snowfall, Open-Meteo's blog says that since it ingests ECMWF precipitation type, snowfall is "more reliable … Previously, Open-Meteo had to approximate snow using a temperature-based threshold" ([blog](https://openmeteo.substack.com/p/new-weather-and-marine-models-integrated)).

**Decision:** we store `precipitation`, `snowfall` and a freezing level for each step. For ECMWF we first try `freezing_level_height` with `models=ecmwf_ifs025`. If it comes back null (**[unverified]**, test in M1), we derive it in the pipeline from `temperature_{1000,925,850,700,600}hPa` and `geopotential_height_*`. That is 10 extra variables, so the request weight is about 1.3.

### 2.3 Range and time step

| Model via Open-Meteo | Grid | Range | Native step | Runs/day |
|---|---|---|---|---|
| ECMWF IFS HRES 9 km (`ecmwf_ifs`) | ~9 km | 15 days | 1 h to 90 h, 3 h to 144 h, then 6 h | 4 |
| ECMWF IFS 0.25° open data (`ecmwf_ifs025`) | ~25 km | 15 days | 3 h, then 6 h after 144 h | 4 (only 00/12 reach 15 days, see §3) |
| ECMWF AIFS Single 0.25° | ~28 km | 15 days | 6 h only | 4 |
| GFS 0.11°/0.25° | ~13/25 km | 16 days | hourly to 120 h, then interpolated from 3 h | 4 |

Sources: [ECMWF API docs](https://open-meteo.com/en/docs/ecmwf-api), [GFS API docs](https://open-meteo.com/en/docs/gfs-api).
Open-Meteo interpolates everything to hourly. **We will not present interpolated hours as real.** The UI scrubber snaps to the native step: 3 h, then 6 h after day 6.

Other useful Open-Meteo facts:
- `cell_selection` defaults to `land`, which picks a nearby cell of *similar elevation* using a 90 m DEM. For a regular grid we must pass `cell_selection=nearest` and `elevation=nan` to get the raw grid cell ([Forecast API docs](https://open-meteo.com/en/docs)). For the point popup we keep the defaults, because there the downscaling is what we want.
- The **Single Runs API** (`single-runs-api.open-meteo.com`, `&run=YYYY-MM-DDTHH:00`) returns one exact model run. That guarantees every batch of our grid comes from the same run, even if a new run lands mid-download ([Single Runs API](https://open-meteo.com/en/docs/single-runs-api)). A 00 UTC run is "generally accessible from approximately 04–06 UTC onwards."
- New-run detection: the [Model Updates page](https://open-meteo.com/en/docs/model-updates) lists last run and availability time per model. It is fed by per-model metadata JSON at a URL of the form `https://api.open-meteo.com/data/<model>/static/meta.json` with `last_run_initialisation_time`. **[unverified URL; confirm in M1]**

### 2.4 How many grid points can we afford?

Domain (covers Sinai, Palestine, Israel, Jordan, Lebanon and Syria): **lat 27.5–37.0 N, lon 32.5–40.0 E**.

| Grid | Points | Weight (≤10 vars) | Calls per run |
|---|---|---|---|
| 0.25°, days 1–7 | 39 × 31 = **1,209** | ~1.0 | ~1,209 |
| 0.5°, days 8–16 | 20 × 16 = **320** | ~1.3 **[unverified]** | ~420 |
| **Per model run** | | | **~1,630** |

Runs fetched: ECMWF 00z and 12z (the only IFS runs that go to 15 days) and GFS 00z and 12z. That is 4 runs, about **6,500 calls/day**, or 65% of the daily cap. Adding GFS 06z/18z for days 1–3 only (0.25°, about 1,209 calls each) would push us to about 8,900/day. Possible, but there would be no margin for retries, so it is not in v1.
- The **600/minute** limit means one run must be paced: about 250 locations per request (which also keeps the GET URL near 4 KB), with a pause of at least 30 s between batches, so roughly 4–5 minutes per run.
- 0.1° coverage (about 7,300 points) is **not affordable** on the free API. It is exactly what the GRIB upgrade unlocks (section 3).

### 2.5 Open-Meteo data on AWS (a middle path)
Open-Meteo publishes its database on AWS Open Data (CC-BY 4.0, updated hourly) ([registry](https://registry.opendata.aws/open-meteo/)). Reading those `.om` files from GitHub Actions avoids API rate limits completely. This is a good **Phase 1.5** if the shared-IP 429 risk materialises. It is **[unverified]** whether ECMWF IFS 0.25 and GFS are both included and how easy the format is to read from Python.

---

## 3. Raw model data (the upgrade path)

### 3.1 ECMWF open data
- Licence: CC-BY-4.0 plus the ECMWF Terms of Use ([ECMWF confluence](https://confluence.ecmwf.int/x/b4PpJw)).
- Steps: "For times 00z & 12z: 0 to 144 by 3, 150 to 360 by 6. For times 06z & 18z: 0 to 144 by 3." **Only 00z and 12z reach 15 days.** ([ECMWF open data](https://www.ecmwf.int/en/forecasts/datasets/open-data))
- Parameters include **`sf` (snowfall water equivalent)**, `tp`, **`ptype` (precipitation type)**, `tprate` and `sd` ([ECMWF open data](https://www.ecmwf.int/en/forecasts/datasets/open-data)). Snowfall `sf` and snow depth were added to open data in late 2025 ([ECMWF forum](https://forum.ecmwf.int/t/new-parameters-coming-to-ecmwf-open-data/14218)). **So snow does not have to be derived**, although we still apply our terrain split.
- Freezing level: `deg0l` (zero-degree level) exists in ECMWF catalogues. Whether it is in the *open* subset is **[unverified]**. Fallback: derive it from `t` and `gh` on the pressure levels, which are in open data (1000, 925, 850, 700, 600, 500 … hPa).
- **New since 20 October 2026:** a **0.1° IFS** stream is published alongside 0.25°, about 2 hours later. AIFS remains 0.25° only. ([ECMWF open data page](https://www.ecmwf.int/node/28188))
- IFS Cycle 50r1 (13 May 2026) moved 06z/18z data to `stream=oper` ([ECMWF dataset page](https://www.ecmwf.int/node/37688)).
- The rolling archive keeps only the last 12 runs (about 2–3 days), and the data is mirrored on AWS, Azure and GCP ([ECMWF open data](https://www.ecmwf.int/en/forecasts/datasets/open-data)).
- The 0.25° open data arrives about 2 hours after the real-time dissemination ([Open-Meteo ECMWF docs](https://open-meteo.com/en/docs/ecmwf-api)). AIFS Single is ready about 5 h 45 min after initialisation ([Open-Meteo blog](https://openmeteo.substack.com/p/new-weather-and-marine-models-integrated)).
- ECMWF's own guidance on marginal snow: "1 or 2°C can make all the difference", and wet snow tends to **over-accumulate** in IFS ([ECMWF forecast user guide](https://confluence.ecmwf.int/x/xpUlK)). This supports our conservative snow ratio and the visible "estimate" labels.

### 3.2 NOAA GFS
- Four cycles a day (00, 06, 12, 18 UTC), with 0.25° files named `gfs.tCCz.pgrb2.0p25.fFFF` ([NCEP NOMADS inventory](https://www.nco.ncep.noaa.gov/pmb/products/gfs/nomads/)). A continuously updated copy is on AWS at `noaa-gfs-bdp-pds` ([UCAR GDEX note](https://gdex.k8s.ucar.edu/datasets/d084001/)). NOAA data on NODD "can be used as desired" ([AWS listing](https://aws.amazon.com/marketplace/pp/prodview-u4bxtndbzw4hk)).
- The fields we need from `pgrb2.0p25` are `APCP` (precip), `CSNOW`/`CRAIN`/`CFRZR`/`CICEP` (categorical type flags, 0/1 per step), `WEASD`/`SNOD`, and `HGT` at the 0 °C isotherm. **[unverified against today's inventory; from NCEP inventory conventions]** GFS has no snow-amount field of its own beyond the water equivalent of snow, so snow amount = `APCP` × `CSNOW` (or WEASD change) × snow ratio.
- Timing: files appear about 3.5–5 h after the cycle **[unverified estimate]**. GRIB filtering (`filter_gfs_0p25.pl` on NOMADS, or byte-range reads using the `.idx` files on AWS) lets us download only our box and variables, a few MB per run.

### 3.3 What the upgrade buys
0.1° ECMWF (about 7,300 points over our box), every run, no API quota, and native precipitation type. The cost is more processing (eccodes/cfgrib in Python, about 3–6 min per run on a GitHub runner **[estimate]**) and larger files. See `architecture.md`, "GRIB upgrade path".

---

## 4. Hosting and quotas

### 4.1 Vercel Hobby
- Non-commercial personal use only ([Vercel Hobby plan](https://vercel.com/docs/plans/hobby)).
- Function max duration 300 s. 100 deployments/day ([Hobby plan](https://vercel.com/docs/plans/hobby-plan), [limits](https://VERCEL.COM/docs/limits/overview)).
- Cron jobs: "Hobby accounts are limited to daily cron jobs", and the time is not precise (a 01:00 job fires any time between 01:00 and 01:59) ([cron usage & pricing](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing)). A newer **Vercel Schedules** (beta) feature appears to allow Hobby runs at most every 15 minutes ([Schedules limits](https://vercel.com/docs/schedules/limits)). It is beta and its limits "may change", so we **do not rely on it**.
- Fast Data Transfer: 100 GB/month on Hobby ([Vercel pricing](https://vercel.com/pricing?gad=1)).

### 4.2 Vercel Blob (Hobby) — the tightest constraint

| Resource | Hobby included per month | What counts |
|---|---|---|
| Storage | 1 GB | monthly average |
| Simple operations | **10,000** | blob read that is a **cache MISS**, `head()` |
| Advanced operations | **2,000** | `put`, `copy`, **`list`**, store creation, **dashboard browsing** |
| Blob data transfer | 10 GB | downloads |

Sources: [Vercel pricing](https://vercel.com/platforms/pricing), [Blob usage & pricing](https://vercel.com/docs/vercel-blob/usage-and-pricing). Cache HITs do not count as simple operations, and `del()` is free ([Blob pricing doc](https://examples.vercel.com/docs/vercel-blob/usage-and-pricing)). Community reports show Hobby Blob stores are **suspended** when a quota is hit ([Vercel community](https://community.vercel.com/t/request-for-one-time-courtesy-reactivation-of-hobby-blob-stores/50703)).

Consequences for the design:
- **Few files per run.** 2 data files plus 1 manifest is 3 puts per model run. At 4 runs/day that is about 360 puts/month, 18% of the advanced-op budget.
- **Never call `list()`** in the pipeline. The manifest keeps the list of runs, and old runs are pruned with `del()` (free).
- **Avoid dashboard browsing** of the store, which also counts.
- The manifest is **not** fetched from Blob by browsers. Next.js reads it on the server and caches it, and the GitHub Action triggers on-demand revalidation after each upload. Browser reads of immutable data files hit the CDN cache after the first miss per region.
- Data transfer: at about 250 KB per session (one model, gzip), 10 GB is about 40,000 sessions/month. Compare view doubles that cost. If the app grows, move data files to GitHub Pages or Cloudflare R2 (zero-egress free tier). Same file format, only the URL changes.

### 4.3 GitHub Actions
- Standard runners are **free and unlimited for public repositories** ([GitHub billing docs](https://docs.github.com/en/billing/concepts/product-billing/github-actions)).
- Private repos on GitHub Free get a monthly allowance, commonly 2,000 Linux minutes. A 2026 article says GitHub now expresses this as a dollar allowance ([dev.to summary](https://dev.to/kalemi/how-github-actions-pricing-works-m0o)), so the exact figure is **[unverified]**. Each job is rounded up to whole minutes. A 30-minute poll that usually exits in 20 s costs 1,440 billed min/month, which is near or over the private limit. **Recommendation: make the repo public**, or poll hourly if it must stay private (720 min/month).
- In a public repo, "scheduled workflows are automatically disabled when no repository activity has occurred in 60 days" ([GitHub docs](https://help.github.com/en/actions/concepts/overview/usage-limits-billing-and-administration)). The pipeline must make a small commit (for example, a `status.json` heartbeat) at least monthly, or we need a keep-alive step.
- Scheduled runs can be late. Delays of minutes to an hour are normal under load, and new repos have reported delays of hours ([community #201738](https://github.com/orgs/community/discussions/201738)). Because the job polls for "new run since last processed" rather than "the run at time X", a late start only delays freshness and never loses a run.

### 4.4 Maps

| Option | Cost and legal | Fit |
|---|---|---|
| **MapLibre GL JS + OpenFreeMap** | Public instance: "no limits on the number of map views or requests … no registration … API keys, or cookies". Attribution is required and added automatically by MapLibre ([OpenFreeMap](https://openfreemap.org), [GitHub](https://www.github.com/hyperknot/openfreemap)). Provided "as-is, with no warranties" ([ToS](https://openfreemap.org/tos/)) | **Chosen.** Vector tiles, WebGL, smooth pinch-zoom, custom layers, RTL labels via plugin |
| MapLibre + Protomaps PMTiles | Self-host one file. Basemap is an ODbL produced work, needs OSM attribution ([Protomaps downloads](https://docs.protomaps.com/basemaps/downloads)). Hosted API free only for non-commercial use ([protomaps.com](https://protomaps.com/)) | **Fallback.** A Levant extract (tens of MB) could sit on GitHub Pages or R2. Avoids depending on one volunteer-run service |
| Leaflet + raster tiles | Free library, but needs a raster tile host. tile.openstreetmap.org is not for heavy use (excluded by brief) | Weaker: raster, no GPU overlay, blurrier on retina |
| deck.gl | Free (MIT), great GPU layers, but still needs a basemap (MapLibre) | Possible **add-on** for later (e.g. particle effects). Too heavy for v1 |

- Arabic labels: MapLibre needs `setRTLTextPlugin(...)` (the `mapbox-gl-rtl-text` plugin) for correct Arabic shaping ([MapLibre example](https://maplibre.org/maplibre-gl-js/docs/examples/add-support-for-right-to-left-scripts/)). We will self-host the plugin file.
- OpenFreeMap's OSM-based labels use the `name` tag by default. Showing `name:ar` / `name:en` by UI language needs a small style edit (a `coalesce` expression). **[verify the OpenMapTiles schema field names in M2]**

---

## 5. Rendering techniques

| Technique | Data size | Animation | Quality | Verdict |
|---|---|---|---|---|
| Pre-rendered PNG per step (server) | Large: 1 image per step per layer per style per zoom | Easy (swap images) | Fixed styling. Cannot do terrain split per pixel or RTL/theme changes | No |
| Vector contour bands (GeoJSON isobands made in the pipeline) | Medium, grows with detail and steps | Polygons can't be blended between steps. Animation looks jumpy | Crisp, but bands are fixed to the pipeline's smoothing | No |
| **Client-side raster from a compact grid** (canvas, then WebGL) | **Smallest**: about 1,200 points × 84 steps × 3 vars × 2 bytes ≈ 600 KB raw, ~150–250 KB gzip | **Smooth**: blend step *n* and *n+1* per pixel | Any style (bands, heat, outline) from one dataset. Terrain split per pixel. Theme-aware | **Chosen** |

How it works on the client:
1. Decode the run file into `Uint16Array`s, then make floats on demand.
2. Upload each needed step as a small float texture, at grid resolution (39×31).
3. In a MapLibre **custom WebGL layer**, the fragment shader does bilinear sampling of the field, time-blending between two steps, sampling a DEM texture, the snow/rain phase split, the band palette lookup, and an anti-aliased band edge or outline using `fwidth()`.
4. MVP shortcut (M2): render the same thing on a 2D canvas into a MapLibre `image`/`canvas` source. Same math, which the prototype uses. Move it to WebGL in M4 if phones struggle.

Animation: play runs at about 4 steps/s, with an `alpha` blend between steps on every animation frame so motion looks continuous. Only the next few steps are prefetched or uploaded.

---

## 6. Elevation and the snow line

Problem: in a 25 km cell around Hebron, the model terrain averages the ridge (900–1,000 m), the western slopes (~400 m) and the Jordan Valley edge. The cell's mean height can be hundreds of metres below the city. Snowfall in the Levant is usually marginal (freezing level 800–1,400 m), so a model can say "rain" for a cell where Hebron gets snow, or the reverse.

Options considered:
1. **Show raw model snowfall.** Honest about the source, but systematically wrong in hills and valleys.
2. **Threshold on 2 m temperature at DEM height (lapse-rate correction).** Needs temperature per step, and the lapse rate varies.
3. **Snow line from freezing level, compared to a DEM (chosen).** Snow level ≈ freezing level − Δ, where Δ ≈ 300 m is a common forecaster rule of thumb **[unverified rule of thumb; to be calibrated]**. Every ~2 km pixel compares its DEM height with the snow line. A linear transition band ±150 m gives a snow fraction from 0 to 1. Snow (cm) = precip (mm) × fraction × 0.7 cm/mm (Open-Meteo's ratio, deliberately conservative for wet Levant snow). Rain = precip × (1 − fraction).
4. **Wet-bulb freezing level** (better physics). Needs humidity profiles, so it belongs in the GRIB phase.

Chosen: **option 3 by default, labelled "terrain-adjusted estimate"**. A toggle shows the model's raw grid snow. The point popup shows both, plus "Snow line about 850 m". The snow line itself can be drawn on the map as a dashed elevation contour.
DEM: Copernicus GLO-90 (free with attribution **[verify exact licence text]**) or SRTM, resampled once to 0.02° (~2 km) over the domain and packed as an 8-bit PNG (about 17 m steps, offset for the Dead Sea at −430 m). About 100 KB, loaded after first paint.
Calibration: compare against known snow events (Jerusalem/Hebron January 2013, February 2015, February 2022, January 2025 **[dates from memory; confirm]**) and tune Δ and the ratio.

---

## 7. How reliable are 10–15 day forecasts?
- ECMWF's 2026 evaluation says skill improved again with IFS Cycle 50r1 (May 2026), and ECMWF still leads on upper-air skill. For surface variables other centres "have partially taken the lead, especially in the short range" ([ECMWF Tech Memo 938](https://www.ecmwf.int/en/elibrary/81748-evaluation-ecmwf-forecasts)). Precipitation skill improves slowly: "+0.5–1%" in 2025 ([ECMWF Newsletter 187](https://www.ecmwf.int/en/newsletter/187/news/forecast-performance-2025)).
- In practice, the large-scale pattern (a cold trough reaching the Levant) is often visible 5–8 days ahead. The *exact* place and amount of precipitation from a single deterministic run is rarely reliable past about 4–5 days. Snow, which depends on a 1–2 °C margin, is even less reliable. Days 8–15 should be read as "a signal for a cold, wet spell", not "8 cm in Hebron on Thursday". **[the 4–5 day figure is a general forecaster consensus. I did not find one current ECMWF number for deterministic precipitation skill horizon.]**
- UI consequences (detailed in `design.md`):
  - Days 8–15 get a visible "less certain" style (hatched day chips, a banner, a coarser grid, and only 2 colour classes plus an outline).
  - The compare view shows a **model agreement** figure (overlap of the GFS and ECMWF snow areas).
  - The popup gives words, not just numbers ("Possible", "Likely if the cold air arrives").
  - Later (v2): ensemble probability (ECMWF ENS / AIFS ENS "probability of ≥1 cm") is the honest way to show days 8–15. AIFS ENS runs 4 times a day to 360 h in 6-hour steps ([ECMWF Set X](https://www.ecmwf.int/en/forecasts/datasets/set-x)).

---

## 8. Similar products (described, not copied)

| Product | What works | What to do better for ThaljCast |
|---|---|---|
| **Windy** | Very smooth animated map. A bottom timeline that is easy to scrub. "New snow" accumulation for 12 h to 10 days ([Windy community](https://community.windy.com/topic/30361/windy-s-practical-features-for-embracing-winter)). Per-point model compare. Ad-free | Many layers and menus hide the one thing our users want. Model compare and frequent runs are partly Premium ([Windy article](https://www.windy.com/-why-upgrade-to-windy-premium-heres-the-full-breakdown/articles/43434)). Freezing altitude shown above *model* ground, not sea level, which mountain users complain about ([Windy community](https://community.windy.com/topic/7633/please-add-freezing-level-in-elevation-above-sea-level/1)). **We: one question (snow or rain, where, when), snow line in metres above sea level, compare free.** |
| **Ventusky** | Beautiful, calm colour fields. Simple layer and time bars. Fast | Little explanation of uncertainty. Day 10 looks as sharp and confident as day 1. **We: visible uncertainty.** |
| **Meteoblue** | Strong point forecasts (meteograms), multi-model point views, clear "predictability" indicator per day **[from product use]** | The map is secondary and the point pages are dense. **We: map-first, with a short popup chart.** |
| **Pivotal Weather** | Many model fields with precise contour maps, used by enthusiasts | Static images, US-centric, no pan/zoom, jargon. **We: interactive, plain words.** |
| **Tropical Tidbits** | Huge model selection, fast static charts, run-to-run "trend" GIFs | Static, expert-only. **Idea to borrow: run-to-run trend ("this run vs previous run") as a later feature.** |

Overall gap: none of these is built around **Levant mountain snow in Arabic first**, with an honest terrain-aware snow line and free area summaries.

---

## 9. Attribution requirements (to show in the app footer and About page)
- **Open-Meteo**: data under CC-BY 4.0. Credit "Weather data by Open-Meteo.com" with a link ([terms](https://open-meteo.com/en/terms)).
- **ECMWF**: CC-BY-4.0 plus the ECMWF Terms of Use. Credit ECMWF as the source, and state that the data has been processed or modified ([ECMWF open data](https://www.ecmwf.int/en/forecasts/datasets/open-data), [confluence](https://confluence.ecmwf.int/x/b4PpJw)). Suggested text: "Contains modified ECMWF open data (CC-BY-4.0). ECMWF does not accept any liability whatsoever for any error or omission in the data, their availability, or for any loss or damage arising from their use." **[standard ECMWF disclaimer wording; verify the current text]**
- **NOAA/NCEP GFS**: US Government public domain. Credit "NOAA/NCEP GFS" as a courtesy and do not imply endorsement.
- **Map**: "OpenFreeMap © OpenMapTiles Data from OpenStreetMap" (added automatically by MapLibre when using OpenFreeMap styles) ([OpenFreeMap GitHub](https://www.github.com/hyperknot/openfreemap)). If Protomaps is used: "Protomaps © OpenStreetMap".
- **DEM**: Copernicus DEM (ESA/Airbus) or NASA SRTM, as appropriate **[verify the exact required wording]**.
- **Geocoding** (if using the Open-Meteo Geocoding API): that data comes from GeoNames (CC-BY 4.0). Credit "GeoNames" **[verify]**.

---

## 10. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Open-Meteo 429 caused by a shared GitHub runner IP | Medium | Late or missing run | Backoff and retry. Skip a run gracefully and keep showing the previous one. Phase 1.5: AWS `.om` mirror. Phase 2: GRIB |
| Open-Meteo weighting heavier than assumed | Medium | Over the daily cap | M1 truth-check. Shrink the domain east of 39° E or drop GFS 12z |
| Blob quota hit leads to store suspension | Low–medium | Whole app dark | Few files per run, no `list()`, manifest served via Next cache, alert on usage. Fallback host ready (GitHub Pages) |
| Non-commercial terms (Vercel Hobby, Open-Meteo free) | Depends on owner | Must upgrade or move | Keep the app ad-free and donation-free until the plan changes. See `questions.md` |
| Snow-line heuristic misleads users | Medium | Trust | "Estimate" labels, show raw model snow on toggle, calibrate on past events, conservative ratio |
| OpenFreeMap outage (one volunteer-run service) | Low | No basemap | Overlay still renders over a plain coastline layer. Protomaps extract as a backup style |
| Scheduled workflow disabled after 60 days idle | Medium (public repo) | Data stops updating | Monthly heartbeat commit by the workflow, plus a stale-data banner in the UI |
| Politically sensitive borders and place names | Medium | User trust | Use the basemap's neutral rendering, keep borders low-contrast, let the owner decide (see `questions.md`) |
