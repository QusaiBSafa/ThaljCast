# ThaljCast: implementation plan

Estimates are for one experienced developer working focused days ("d"). They include tests and review, but not waiting on outside answers. The total for a solid v1 is **about 19–24 days**.

## What runs where

| Concern | Where | Why |
|---|---|---|
| Detect new model runs, fetch, pack, upload, revalidate, prune | **GitHub Actions** (cron every 30 min, plus manual dispatch) | Vercel Hobby cron is once a day. Actions is free for public repos |
| Processed forecast files and manifest | **Vercel Blob** (public store) | Immutable run files with CDN caching. The app never redeploys for new data |
| App shell, manifest injection, `/api/manifest`, `/api/revalidate` | **Vercel (Next.js)** | Static plus ISR, well within Hobby limits. No long functions |
| Basemap tiles | **OpenFreeMap** public instance | Free, no key. Protomaps extract as backup |
| Point popup and search | **Browser → Open-Meteo** (forecast and geocoding APIs) | Exact point and elevation downscaling. Load spread across users |
| DEM (0.02°, 8-bit PNG) | **Static asset in the Next.js `public/`** | Built once by a script. Changes almost never |

## Milestones

### M0. Repo and decisions (0.5 d)
- Owner answers `questions.md` (public repo? domain? Arabic reviewer? borders and names policy?).
- Set up Next.js, TypeScript, ESLint, Prettier and Vitest. Add a CI workflow (lint, typecheck, test).
- Create the Vercel project (Hobby) and a Blob store. Add secrets to GitHub.
- **Done when:** an empty app deploys from `main` and CI is green.

### M1. Data truth check and ingest v1 (3–4 d), runs in GitHub Actions
1. **API truth check (first hour).** From a GitHub runner, do real calls:
   - Read the "equivalent to N calls" weight for our exact query (≤10 vars, 0–168 h and 168–360 h).
   - Confirm `freezing_level_height` is non-null for `ecmwf_ifs025`. If not, switch to the pressure-level derivation.
   - Confirm the `start_hour`/`end_hour` (or `forecast_hours`) parameter names, and that the Single Runs API accepts multi-location requests.
   - Confirm the model metadata endpoint (`.../static/meta.json`) and its fields.
   - Update `investigation.md` with the real numbers.
2. `scripts/ingest/openmeteo.ts`: grid generation, batching (≤250 points, ~35 s pacing), retries, step aggregation (3 h/6 h), validation.
3. `scripts/ingest/tcf.ts`: TCF writer plus a reader shared with the app (`packages/tcf`), with round-trip unit tests.
4. Upload to Blob (`@vercel/blob` `put`, no `list`), write `latest.json`, prune with `del`, POST revalidate.
5. `.github/workflows/ingest.yml`: cron `7,37 * * * *`, concurrency group, 20 min timeout, monthly heartbeat commit.
- **Done when:** two consecutive real runs per model land in Blob, the manifest updates, and a no-op poll takes under 30 s.

### M2. Map and overlay MVP (4–5 d), runs in Vercel and the browser
- MapLibre plus OpenFreeMap light and dark styles. RTL plugin self-hosted. Label language by locale.
- TCF fetch and decode via `DecompressionStream`. Field store with LRU and prefetch.
- Canvas overlay (same math as `prototype.html`): bilinear, terrain split with DEM, bands plus soft outline, day 8+ zone style, snow-line contour.
- DEM build script (`scripts/dem/build.py`: Copernicus GLO-90 or SRTM, resampled to 0.02°, packed to PNG). Check the licence text.
- Layer switch, model switch, legend, freshness pill.
- **Done when:** on a mid-range Android phone, first overlay appears under 2.5 s on 4G and panning stays at about 60 fps.

### M3. Timeline and animation (2–3 d)
- Day chips with per-day maxima and the "less certain" style. Scrubber snapping to native steps. Play/pause with step blending. "This step" or "Total" mode.
- URL state (`?l=&m=&t=&z=&c=`). Keyboard shortcuts. Reduced-motion handling.
- **Done when:** playing through 15 days never stalls more than 100 ms, and days 8–15 load lazily.

### M4. Point popup, search, my location (2 d)
- Popup and bottom sheet with a direct Open-Meteo call (`ecmwf_ifs` and `gfs_seamless`, elevation default), with a fallback to grid values. 48 h chart.
- Geocoding search (Arabic and English), biased to the domain. Geolocation flow with a denial message.
- **Done when:** tapping Hebron shows the point forecast within 1 s on 4G, and the grid fallback works offline.

### M5. Drawing tools and area summary (2–3 d)
- terra-draw (freehand, circle, polygon). Up to 5 shapes in `localStorage`. Share via URL.
- Area summary (total, peak, % above snow line, chart), computed client-side from loaded grids and DEM.
- **Done when:** summary numbers match a reference computation in unit tests (±1%).

### M6. Compare view (1.5–2 d)
- Swipe divider (default) and side-by-side (desktop). Agreement % over the view. Dual values in the popup.
- **Done when:** the swipe stays smooth at 60 fps and RTL puts ECMWF on the start side.

### M7. Arabic, RTL, accessibility, polish (2–3 d)
- Full translations reviewed by a native Levantine Arabic speaker. Bidi checks (`<bdi>`). Digit setting.
- Accessibility audit (axe plus a manual screen-reader pass on iOS VoiceOver and Android TalkBack). Contrast checks in both themes.
- Empty, loading, error and stale states. About and method page with attributions.
- **Done when:** there are no axe violations at "serious" or above, and every screen works in `ar` and `en` in both themes.

### M8. Calibration and launch (1.5–2 d)
- Back-test the snow-line Δ (300 m) and ratio (0.7) on 3–4 past Levant snow events using Open-Meteo's historical forecast API. Adjust the defaults.
- Usage alarms: a weekly GitHub Action that reads Vercel usage (or a manual checklist) for Blob ops and transfer.
- Production domain and launch checklist.
- **Done when:** the owner signs off on Hebron, Jerusalem, Amman and Mount Hermon test cases.

### Later (not in v1)
| Item | Estimate | Notes |
|---|---|---|
| WebGL custom layer (replace the canvas overlay) | 2–3 d | Only if M2 performance targets are missed on low-end phones |
| Phase 1.5: read Open-Meteo `.om` files from AWS | 2 d | If shared-IP 429s show up |
| Phase 2: GRIB ingest (ECMWF 0.1° open data, GFS byte ranges) | 5–7 d | Python with eccodes. Same TCF output, so no frontend change |
| Ensemble probability layer ("chance of ≥1 cm") | 3–4 d | ECMWF ENS / AIFS ENS. Best honest view for days 8–15 |
| PWA offline cache of the last run | 1 d | Service worker |
| Run-to-run trend ("this run vs. previous") | 1–2 d | Manifest already lists previous runs |

## Order and dependencies
```
M0 → M1 ──────────────┐
      └→ (fixtures) → M2 → M3 → M4 → M5 → M6 → M7 → M8
```
M2 can start on day 2 using a **fixture TCF file** made by the M1 writer from saved API responses, so frontend and pipeline work can run in parallel.

## Testing strategy
- Unit tests: TCF round-trip, step aggregation (hourly to 3 h/6 h), snow split maths, area summary, i18n key coverage.
- Pipeline dry-run mode (`--dry-run`), which writes to a local folder instead of Blob. Used in CI against recorded responses.
- Playwright smoke tests: load, switch layer and model, scrub, popup, draw, `ar` and `en`, light and dark, mobile viewport. No console errors allowed. The same approach was used to check `docs/prototype.html`.
- Visual snapshots for the legend and the timeline in both directions.
