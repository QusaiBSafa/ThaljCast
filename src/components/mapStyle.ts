import type { StyleSpecification } from "maplibre-gl";
import type { Lang } from "@/i18n/dict";
import type { Theme } from "@/overlay/palette";
import { PALESTINE, relabelTextField, replacedFeatureExpr } from "@/lib/placeNames";

const POSITRON = "https://tiles.openfreemap.org/styles/positron";

/** Last-resort style so the forecast overlay still shows if the basemap can't load. */
const FALLBACK: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: "background", type: "background", paint: { "background-color": "#e8edf3" } }],
};

let baseStyle: Promise<StyleSpecification> | null = null;

function loadBase(): Promise<StyleSpecification> {
  baseStyle ??= fetch(POSITRON)
    .then((r) => {
      if (!r.ok) throw new Error(`style HTTP ${r.status}`);
      return r.json() as Promise<StyleSpecification>;
    })
    .catch(() => {
      baseStyle = null; // allow a retry on the next theme or language change
      return FALLBACK;
    });
  return baseStyle;
}

type AnyLayer = Record<string, unknown> & {
  id: string;
  type: string;
  paint?: Record<string, unknown>;
  layout?: Record<string, unknown>;
};

function darken(layer: AnyLayer) {
  const paint = (layer.paint ??= {});
  const id = layer.id.toLowerCase();
  switch (layer.type) {
    case "background":
      paint["background-color"] = "#0e1522";
      break;
    case "fill":
      paint["fill-color"] = id.includes("water") ? "#14243a" : id.includes("building") ? "#1a2638" : "#121c2c";
      delete paint["fill-outline-color"];
      break;
    case "line":
      paint["line-color"] = id.includes("water") ? "#1a3050" : "#233149";
      break;
    case "symbol":
      paint["text-color"] = "#a9b8cf";
      paint["text-halo-color"] = "#0e1522";
      break;
  }
}

/** Where our single country label goes: the northern Negev, clear of the Hebron / Jerusalem / Beersheba city labels. */
export const PALESTINE_LABEL_AT: [number, number] = [34.85, 30.75];
export const PALESTINE_LABEL_ID = "thaljcast-country-palestine";

/** A country-label layer in an OpenMapTiles style (OpenFreeMap positron: label_country_1..3). */
function isCountryLabel(l: AnyLayer): boolean {
  if (l.type !== "symbol") return false;
  if (l.id.toLowerCase().includes("country")) return true;
  return l["source-layer"] === "place" && JSON.stringify(l.filter ?? "").includes('"country"');
}

/**
 * Map labels (docs/map-labels.md):
 * - every name-based symbol layer gets its text in the UI language, wrapped by relabelTextField(),
 *   so any feature named Israel (or a Palestinian-territories variant) in name / name:en / name:ar /
 *   name:latin / ... reads "Palestine" / "فلسطين" instead;
 * - in country-label layers those features get an empty label, and one "Palestine" / "فلسطين" label
 *   is added at PALESTINE_LABEL_AT, styled like the basemap's own country labels. This avoids two
 *   identical labels (one from each OSM country node) and places the label in the middle of the land.
 * Geometry is never touched.
 */
export function restyle(base: StyleSpecification, theme: Theme, lang: Lang): StyleSpecification {
  const style = structuredClone(base);
  const textField =
    lang === "ar"
      ? ["coalesce", ["get", "name:ar"], ["get", "name"]]
      : ["coalesce", ["get", "name:en"], ["get", "name:latin"], ["get", "name"]];
  const layers = style.layers as unknown as AnyLayer[];
  let countryTemplate: AnyLayer | null = null;
  let lastCountry = -1;
  layers.forEach((l, i) => {
    if (l.id.toLowerCase().startsWith("boundary")) {
      l.layout = { ...(l.layout ?? {}), visibility: "none" };
      return;
    }
    if (l.type === "symbol" && l.layout && JSON.stringify(l.layout["text-field"] ?? "").includes("name")) {
      if (isCountryLabel(l)) {
        l.layout["text-field"] = ["case", replacedFeatureExpr(), "", textField];
        countryTemplate ??= l;
        lastCountry = i;
      } else {
        l.layout["text-field"] = relabelTextField(textField, lang);
      }
    }
  });
  if (countryTemplate) {
    const t = countryTemplate as AnyLayer;
    style.sources[PALESTINE_LABEL_ID] = {
      type: "geojson",
      data: { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: PALESTINE_LABEL_AT } },
    };
    const label: AnyLayer = {
      id: PALESTINE_LABEL_ID,
      type: "symbol",
      source: PALESTINE_LABEL_ID,
      layout: { ...structuredClone(t.layout ?? {}), "text-field": PALESTINE[lang] },
      paint: structuredClone(t.paint ?? {}),
    };
    if (typeof t.minzoom === "number") label.minzoom = t.minzoom;
    if (typeof t.maxzoom === "number") label.maxzoom = t.maxzoom;
    layers.splice(lastCountry + 1, 0, label);
  }
  if (theme === "dark") for (const l of layers) darken(l);
  return style;
}

/** The basemap for a theme and language. Borders are hidden (see docs/questions.md, item 3). */
export async function buildStyle(theme: Theme, lang: Lang): Promise<StyleSpecification> {
  return restyle(await loadBase(), theme, lang);
}
