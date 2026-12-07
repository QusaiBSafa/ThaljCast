# Map labels and country names

ThaljCast shows **Palestine** (Arabic **فلسطين**) wherever its data sources would show "Israel". The
various "Palestinian Territories" spellings become the same name. This changes text only. Land, coastlines and
other geometry are never hidden or moved, and country borders stay hidden as before (`questions.md`, item 3).

## Where names come from

| Source | Where it shows | Handled in |
|---|---|---|
| OpenFreeMap positron (OpenMapTiles schema), fetched in the browser | Basemap labels | `src/components/mapStyle.ts` → `restyle()` |
| Open-Meteo geocoding (`country`, `country_code`) | Search result subtitles | `src/data/point.ts` → `placeDetail()` |

Both use `src/lib/placeNames.ts`, which holds the list of names that get replaced. The tests are in
`src/lib/placeNames.test.ts`.

## Basemap (MapLibre style)

`restyle(base, theme, lang)` changes the downloaded style before MapLibre sees it:

1. **Every name-based symbol layer.** The `text-field` becomes the label in the UI language
   (`name:ar`, else `name`, in Arabic; `name:en`, else `name:latin`, else `name`, in English). It is wrapped by
   `relabelTextField()`:
   ```
   ["case", <feature is Israel/Palestine under any name key>, "Palestine" | "فلسطين", <original>]
   ```
   The test checks `name`, `name:en`, `name:ar`, `name:latin`, `name_en`, `name_int` and `name:he`. The
   value is lower-cased with `downcase` and compared with `in` against a literal list ("Israel",
   "Israël", "إسرائيل", "اسرائيل", "ישראל", "State of Israel", "Palestinian Territories",
   "الأراضي الفلسطينية", and others). The match is exact, so names such as "Israel Museum" are not changed.
2. **Country-label layers** (id contains `country`, or `source-layer: place` with a `country` filter). OSM has
   two country nodes here: Israel's and the Palestinian territories'. Relabelling both would show
   "Palestine" twice, with one label in the southern Negev and one in the West Bank. So in these layers the
   two features get an empty label. One label is added instead (`thaljcast-country-palestine`, a
   GeoJSON point at `PALESTINE_LABEL_AT`, 30.75 N, 34.85 E in the northern Negev). That point is in the
   middle of the land, and the Hebron, Jerusalem and Beersheba city labels stay clear of it. The label copies
   the basemap's own country-label layout and paint (font, size, halo, zoom range), and it sits just
   above that layer.

We use `case` expressions, not extra `filter`s, because positron's filters may use the legacy syntax. Legacy
and expression filters cannot be mixed in one `all`.

MapLibre 6 shapes Arabic itself, so no RTL text plugin is needed.

## Search results

`placeDetail()` builds the "Region, Country" subtitle. The country goes through
`displayCountry(name, lang, code)`, which returns "Palestine"/"فلسطين" when the ISO code is `IL` or
`PS`, or when the name is on the list. Arabic spellings are normalized first (hamza forms, ta marbuta,
diacritics, tatweel). A region that would repeat the country is dropped.

## Testing without network

The sandbox cannot reach OpenFreeMap. `placeNames.test.ts` runs `restyle()` on a small local style shaped
like positron's label layers. It checks the result with `validateStyleMin`, and it evaluates the generated
expressions on sample features with `@maplibre/maplibre-gl-style-spec`, in both languages and both themes.

## Changing it

- To add a spelling, add it to `REPLACED` in `placeNames.ts`. Use the raw OSM form too, if it differs
  after normalization.
- To move the label, change `PALESTINE_LABEL_AT` in `mapStyle.ts`.
- If OpenFreeMap renames its country layers, step 1 still relabels them, but there may then be two labels.
  Update `isCountryLabel()`.
