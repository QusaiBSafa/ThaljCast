# ThaljCast: product and interface design

ThaljCast (from Arabic ثلج, "snow") answers one question fast: **where will snow (or rain) fall, and when?** Everything else is secondary. The clickable mock-up is `docs/prototype.html`, which works offline with no network.

## 1. Principles
1. **Map first.** The map fills the screen. Controls float on it and never hide the place the user is looking at.
2. **One question at a time.** You see one layer (Snow or Rain) and one model (or a compare view). There is no wall of layers.
3. **Honest about time.** Steps snap to what the model really produces. Days 8–15 look different because they *are* different.
4. **Mountains matter.** The snow line is shown in metres above sea level. Snow is terrain-adjusted and labelled as an estimate.
5. **Arabic is not a translation afterthought.** RTL is designed from the start, Arabic is the default for Arabic browsers, and digits are readable in both.
6. **Calm and beautiful.** Soft glass panels, generous radius, one accent colour per layer, no ads.

## 2. Users and key flows

**Primary persona:** Hebron resident (about 900 m). Asks "Will it snow on us this week? Will roads to Jerusalem be white? Is it rain in Bethlehem but snow on the hills?"
**Secondary:** farmers and shepherds (rain totals), skiers (Mount Hermon, Faraya, Mzaar), drivers on the Amman–Petra Desert Highway (the Ras an-Naqab and Tafila heights), and teachers and parents (school closures after snow).

### Flow A: "Will it snow here?" (target: 10 seconds)
1. Open the app. The map is centred on the last view, or on the user's location if they allowed it, or on the Levant overview. Layer = Snow, model = ECMWF, time = next step with precipitation (or "now").
2. The day chips show a small snowflake marker on days where snow is forecast anywhere in view.
3. Tap a day chip. The map jumps to that day's wettest step, and the scrubber shows the hours.
4. Tap your town. The popup gives the snow total for that day, the snow line, and a 48 h mini chart.

### Flow B: "Plan around it" (drive or trip)
1. Search "Petra" or drag the map there.
2. Switch to **Total** mode to see accumulations up to the selected time.
3. Press play to watch the system move. Pause on the step where the band reaches the highway.
4. Draw a polygon along the route, or a circle around a town. The summary sheet shows the total over time and the peak hour.

### Flow C: "Do the models agree?"
1. Model switch, then **Compare**. The map splits with a draggable divider (ECMWF on the start side, GFS on the end side). In RTL, start is the right side.
2. The top pill shows **Agreement: 62%** (overlap of the "any snow" areas at this step) plus a word: *Fair*.
3. The popup in compare mode shows both models' numbers side by side.

## 3. Screens and layout

### 3.1 Desktop (≥ 1024 px)
```
┌───────────────────────────────────────────────────────────────────────────────┐
│ [❄ ThaljCast]  [🔍 Search place…]      [Snow|Rain] [ECMWF|GFS|Compare] [● 00Z · 3h ago] [AR] [☾] │
│                                                                                │
│  ┌─ Draw ─┐                                                    ┌─ Legend ──┐   │
│  │ ✎ ◯ ⬠ │                                                    │ cm / 3 h  │   │
│  │ ⌖ (me) │                MAP (full bleed)                    │ ▇ 0.5 …   │   │
│  └────────┘                                                    │ Terrain-  │   │
│                                                                │ adjusted  │   │
│                       ┌─ Popup ───────────┐                    └───────────┘   │
│                       │ Hebron · 930 m    │                                    │
│                       │ Snow line ~850 m  │      ┌─ Area summary (if drawn) ─┐ │
│                       │ ▁▃▇▅▂ 48 h        │      │ Total 6.4 cm · Peak 03:00 │ │
│                       └───────────────────┘      │ ▁▂▅█▆▃▁  chart            │ │
│                                                  └───────────────────────────┘ │
│ ┌─ Timeline ────────────────────────────────────────────────────────────────┐ │
│ │ ▶  Mon7 Tue8 Wed9❄ Thu10❄ Fri11 Sat12 Sun13 │ Mon14 … Mon21 (less certain)│ │
│ │    |---|---|---|---|---|---|---●---|  Wed 9 Dec, 06:00 (3-hourly)  [This 3 h|Total]│ │
│ └────────────────────────────────────────────────────────────────────────────┘ │
└───────────────────────────────────────────────────────────────────────────────┘
```

### 3.2 Mobile (< 640 px, portrait)
```
┌──────────────────────────┐
│ [🔍 Search]   [AR] [☾]   │   ← top bar, 48 px
│ [Snow|Rain] [ECMWF ▾] ●  │   ← segmented controls, 40 px; ● = freshness dot
│                          │
│        MAP               │
│                    [⌖]   │   ← my-location FAB
│                    [✎]   │   ← draw FAB, expands to 3 tools
│                          │
│ ┌──────────────────────┐ │
│ │ legend strip (1 row) │ │   ← collapsible, 28 px
│ ├──────────────────────┤ │
│ │ ◀ Tue8 Wed9 Thu10 ▶  │ │   ← chips scroll horizontally
│ │ ▶ |--●------| 06:00  │ │   ← scrubber, thumb ≥ 44 px
│ └──────────────────────┘ │
└──────────────────────────┘
```
- Popup and area summary open as a **bottom sheet** (snap points at 35% and 85% height), never as a floating box that covers the finger.
- Safe-area insets (`env(safe-area-inset-bottom)`) are respected.
- Landscape phones use the desktop layout with a compact timeline.

### 3.3 About and method sheet
A plain-language "How this works" sheet: what GFS and ECMWF are, why they disagree, what "terrain-adjusted" means, why days 8–15 are fuzzy, plus data credits. It opens from the freshness pill and the footer.

## 4. Interaction details

### 4.1 Layer switch (Snow / Rain)
- A segmented control. The Snow accent is ice blue (`#7cc4ff`) and the Rain accent is teal (`#2fbfa5`).
- Switching keeps the time and view. The legend animates to the new scale (200 ms cross-fade).
- Keyboard: arrow keys move between segments (radio-group semantics).

### 4.2 Model switch and freshness
- Segments: ECMWF · GFS · Compare.
- The **freshness pill** shows a coloured dot and text: "ECMWF 00Z run · updated 3 h ago". Green if under 9 h old, amber 9–18 h, red over 18 h ("Data delayed"). Tapping it shows run time, availability time, next expected run, and source (Open-Meteo or GRIB).
- **Compare:** swipe divider by default, with a "side by side" option on desktop (two synced maps). Each half is labelled at the top with its model and run. Agreement % uses the intersection-over-union of the "≥ 0.5 cm" areas within the current view.

### 4.3 Timeline
- **Day chips**: 15 chips (16 for GFS, but the UI caps at 15 to match ECMWF), each showing weekday plus date in the user's locale. Each chip has a tiny bar showing the maximum precipitation in view for that day, coloured by layer.
- **Less certain**: from day 8, chips get a diagonal hatch, lower contrast and a dotted border. A divider label reads "less certain →". Selecting one shows a banner: *"Day 9: rough guide only. Models often change this far out."*
- **Hour scrubber**: ticks only at native steps (3 h up to +144 h, 6 h after). The label states it: "3-hourly" or "6-hourly". Dragging snaps to steps. Between steps, the overlay blends smoothly during playback only.
- **Play/Pause**: 4 steps/s, loops within the selected day by default. A long press or a menu option loops all days. Space bar toggles. Reduced-motion users get step-by-step changes without blending.
- **Mode**: "This step" (amount falling in the 3 h or 6 h step ending at the shown time; the same thresholds apply to both, and the legend states the step length) or "Total" (accumulated from now to the shown time). The legend scale changes with the mode.
- Times show in the user's device time zone, with the UTC run time in the detail view. The zones in the region differ in winter: Palestine, Israel, Lebanon and Egypt use UTC+2, while Jordan and Syria have used UTC+3 all year since 2022 **[from memory; verify]**. A Hebron user viewing Amman must therefore see times labelled by *their own* clock. The popup states the zone (e.g. "06:00 your time").

### 4.4 Map interaction
- Drag to pan, wheel or pinch to zoom, double-tap to zoom in, two-finger rotate disabled (north stays up, which is less confusing).
- Zoom limits: z5 (whole Levant plus Cyprus) to z12 (town level). Beyond z10 a note says "Forecast detail is about 25 km. Zooming shows terrain detail, not more forecast detail."
- Bounds: soft-limited to the data domain plus 2°. Outside it the overlay fades out and a hint says "Forecasts cover the Levant only".
- **Tap a point**: popup or sheet with the place name (reverse geocode from the nearest known place or coordinates), elevation, snow line, the selected step's value, total for the day, and a 48 h chart (bars per 3 h step: snow in layer colour, rain in grey), plus model numbers in compare mode. The data comes from Open-Meteo point API in the real app.
- **Search**: Open-Meteo geocoding (Arabic and English names), results biased to the domain. Shows country and elevation. Enter flies to the result.
- **My location**: asks permission only when tapped. On success, a pulsing dot and fly-to. On denial: "Location is off. Search for your town instead." Nothing is stored.

### 4.5 Drawing tools
- Three tools: **Freehand** (lasso), **Circle** (drag a radius, with a live km label), **Polygon** (tap points, double-tap or tap the first point to close). Esc or Cancel aborts.
- After closing a shape, the area summary opens:
  - Name (editable, e.g. "Hebron hills"), area in km², and how much of it lies above the current snow line (%).
  - **Total** snow (cm, area-average) or rain (mm) from now to the end of the selected day (switchable to "whole forecast").
  - **Peak**: the 3 h step with the highest area-average, with time.
  - **Chart**: bars per step over the window. Days 8+ are hatched.
  - Actions: Rename, Delete, Share (encodes the shape in the URL).
- Up to 5 shapes. They are stored in `localStorage` only.

### 4.6 Rendering (how precipitation is drawn)
The prototype shows four options side by side over the same data (`prototype.html` → "Rendering options" panel):

| Option | Pros | Cons |
|---|---|---|
| **A. Smooth contour bands** (recommended) | Discrete, readable, matches the legend, works in grayscale, clear edges for "where" | Can suggest false precision if edges are too sharp. We soften the edges |
| B. Proportional bubbles | Good for comparing towns. Countable | Implies points, not areas. Cluttered when zoomed out. Hides the shape of the snow zone |
| C. Soft heat layer | Pretty, great in animation | Values hard to read. Edges ambiguous. Light snow vanishes on light basemaps |
| D. Free-form outlined zone | Friendly "zone" feel. Communicates uncertainty well | Loses amount information. Hand-drawn look can seem un-serious at short range |

**Recommendation: A, smooth contour bands with a soft outline at the "any snow" edge (0.5 cm).** For days 8–15 the same renderer switches to **D-style**: 2 classes ("possible" and "likely heavy") with a dashed outline and lighter fill, so the look itself says "less certain". Runner-up: C (heat) for rain-only, if testing shows people prefer it.

Rendering details:
- Bands are **vector contours** (`src/overlay/contours.ts`, `vectorLayer.ts`). The grid is upsampled 8× with a monotone cubic spline (`interp.ts`). This is smooth, it passes through every grid value, and it never overshoots, so it makes no negative values and no false peaks. Marching squares then traces each threshold into GeoJSON, and MapLibre draws the result with its own anti-aliasing. Edges stay crisp at every zoom and pixel ratio. Days 8–15 (0.5°) are moved onto the 0.25° grid with the same spline, so they show no diamond-shaped artefacts.
- A darker 1 px line marks the lowest threshold. Faint lines separate the inner bands. Contour lines are not drawn where a wet area is cut off by the edge of the data domain.
- A raster fallback (`render.ts`, same spline) is used with `?overlay=raster` or if contouring fails.
- Cost on a desktop CPU: about 5–9 ms per step for contouring, versus 16–18 ms for the old 800 px raster. Tiling then runs in MapLibre's worker.
- Overlay opacity is 0.78 (light theme) or 0.85 (dark theme). Basemap labels render *above* the overlay so towns stay readable.
- Values below the first threshold are fully transparent. There is no "zero" colour.

## 5. Colour scales and legend

### 5.1 Snow (cm). "This step" thresholds: 0.5, 1, 2, 4, 8, 15. "Total" thresholds: 1, 2, 5, 10, 20, 40
| Class | Light theme | Dark theme | Label (en / ar) |
|---|---|---|---|
| 1 | `#cfe8ff` | `#bfe0ff` | Dusting / رشّة |
| 2 | `#9fd0ff` | `#93c8ff` | Light / خفيف |
| 3 | `#6aa8ff` | `#6aa8ff` | Moderate / متوسط |
| 4 | `#5b7cf0` | `#7c8cff` | Heavy / كثيف |
| 5 | `#7a55d9` | `#a07cff` | Very heavy / كثيف جدًا |
| 6 | `#b13fc0` | `#e27cf0` | Extreme / استثنائي |

The colours run from cold blue to violet and magenta. That keeps snow distinct from rain, readable for common colour-vision deficiencies (luminance decreases steadily), and avoids the red that signals "danger" in weather apps.

### 5.2 Rain (mm). "This step" thresholds: 0.5, 1, 2, 5, 10, 20. "Total" thresholds: 1, 5, 10, 20, 40, 70
`#bdf0d8 → #6fd6b4 → #2fbfa5 → #1f93b8 → #2a5fb0 → #2c2f8f`, green-teal to deep blue. Luminance decreases monotonically.

### 5.3 Legend
- Compact horizontal strip. Steps (not a gradient) labelled with thresholds and unit. The word label for the hovered class appears on hover or tap.
- Header: "Snow · cm per 3 h · terrain-adjusted" (or "model grid"). The info button explains what that means.
- In Arabic the strip runs right to left (low values on the right). Numbers stay as Western digits by default with an option for Arabic-Indic digits (see §6).
- A colour-blind check is done with simulated deuteranopia and protanopia (prototype palette checked by luminance order).

## 6. Arabic and RTL
- `<html lang="ar" dir="rtl">` for Arabic. All layout uses logical CSS properties (`inset-inline-start`, `padding-inline-end`), so the mirror needs no extra CSS.
- **What mirrors:** panel positions, chip order (day 1 on the right), the scrubber direction (time flows right to left), the play icon (pointing left), the compare divider (ECMWF on the right), and drawer slide direction.
- **What does not mirror:** the map itself, compass and north, the chart time axis inside the popup (it follows the scrubber, so it is mirrored for consistency), units, and model names (GFS and ECMWF stay Latin).
- **Fonts:** "IBM Plex Sans Arabic" or "Noto Sans Arabic" (self-hosted, OFL) for Arabic, and "Inter" for Latin. The fallback is the system UI font. Tabular numerals for times and values.
- **Digits:** default Western Arabic digits (0–9), which are common on Levantine phones and avoid mixed-direction bugs. A setting switches to Arabic-Indic (٠–٩) via `Intl.NumberFormat('ar-u-nu-arab')`.
- **Dates:** `Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric' })`. Arabic weekday names (الإثنين …). Gregorian calendar by default.
- **Map labels:** MapLibre RTL plugin, with a style expression `coalesce(name:ar, name)` in Arabic and `coalesce(name:en, name:latin, name)` in English.
- **Bidi in mixed strings:** wrap numbers with units in `<bdi>` (e.g. `<bdi>12 cm</bdi>`) to avoid "cm 12" reordering issues. Use Arabic unit names ("سم", "مم") in Arabic.

## 7. States
| State | What the user sees |
|---|---|
| First load | Shell instantly (skeleton chips, map style loading). Overlay fades in when data arrives. A thin progress line runs under the top bar |
| Loading days 8–15 | The tapped chip shows a spinner. The rest stays usable |
| No precipitation in view | A friendly empty note on the map: "No snow expected here on Wed 9 Dec." with a button: "Jump to next snow" |
| No precipitation at all in 15 days | "No snow in the whole forecast. Enjoy the sun." Rain layer suggested |
| Data stale (> 18 h) | Freshness pill turns amber or red, with a banner: "Forecast update delayed. Showing run from Sun 00Z." |
| Data failed to load | Inline card: "Couldn't load the forecast. Check your connection." Retry button. The map stays interactive |
| Popup point fetch failed | Popup shows grid-based values with a note "Detailed point forecast unavailable" |
| Offline (PWA) | Last viewed run cached by a service worker (v2), with an "Offline: showing saved forecast from …" banner |
| Outside domain | Overlay fades, with a hint pill: "Forecasts cover the Levant only." |
| Location denied | Toast: "Location is off. Search for your town instead." |

## 8. Accessibility
- WCAG 2.2 AA targets: text contrast ≥ 4.5:1 on panels. Controls are at least 44 × 44 px on touch.
- Every control is reachable by keyboard in a logical order (top bar, then map, then timeline). The map has `role="application"` with keyboard pan (arrows) and zoom (+/−).
- Day chips form a `role="tablist"`. The scrubber is a native `input type=range` with `aria-valuetext="Wednesday 9 December, 06:00, 3-hourly step"`.
- Values are never encoded by colour alone: the popup and summary always show numbers and words. The legend has text labels.
- Live region (`aria-live="polite"`) announces "Showing snow, ECMWF, Wednesday 06:00" after time or layer changes (throttled).
- `prefers-reduced-motion`: no cross-step blending, no fly-to animations, no pulsing dot.
- A text alternative: "List view" (v2) gives the top 10 places with snow for the selected day.

## 9. Visual style (dark and light)
- **Theme tokens**:
  - Light: background map `positron`, panels `rgba(255,255,255,0.78)` with `backdrop-filter: blur(14px)`, text `#0f1a2a`, muted `#5b6b80`, border `rgba(15,26,42,0.08)`.
  - Dark: basemap dark variant, panels `rgba(14,20,32,0.72)`, text `#e8eef8`, muted `#93a3b8`, border `rgba(255,255,255,0.08)`.
- **Shape**: 16 px panel radius, 999 px pills, 12 px chip radius. Soft shadow `0 8px 30px rgba(0,0,0,0.12)`.
- **Accent**: changes with the layer (snow ice blue, rain teal) for the selected chip, scrubber fill and active segment.
- **Motion**: 160–220 ms ease-out for panels. Overlay cross-fade between steps during play.
- **Brand mark**: a simple six-armed snowflake glyph drawn from lines (our own), plus the wordmark "ThaljCast · ثلج".
- The default theme follows `prefers-color-scheme`. The toggle remembers the choice.

## 10. Content and microcopy (examples)
| Key | English | Arabic |
|---|---|---|
| layer.snow | Snow | ثلج |
| layer.rain | Rain | مطر |
| model.compare | Compare | مقارنة |
| fresh | {model} {run} run · updated {ago} | تشغيل {model} {run} · تحديث قبل {ago} |
| lessCertain | Less certain | أقل يقينًا |
| banner.far | Day {n}: rough guide only. Models often change this far out. | اليوم {n}: دليل تقريبي فقط. النماذج تتغيّر كثيرًا في هذا المدى. |
| snowline | Snow line about {m} m | خط الثلج حوالي {m} م |
| terrainAdj | Terrain-adjusted estimate | تقدير معدّل حسب التضاريس |
| empty | No snow expected here on {day}. | لا ثلج متوقّع هنا يوم {day}. |

Arabic strings should be reviewed by a native speaker from the target region. See `questions.md`.
