import type { StyleSpecification } from "maplibre-gl";
import type { Lang } from "@/i18n/dict";
import type { Theme } from "@/overlay/palette";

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

/** The basemap for a theme and language. Borders are hidden (see docs/questions.md, item 3). */
export async function buildStyle(theme: Theme, lang: Lang): Promise<StyleSpecification> {
  const base = await loadBase();
  const style = structuredClone(base);
  const textField =
    lang === "ar"
      ? ["coalesce", ["get", "name:ar"], ["get", "name"]]
      : ["coalesce", ["get", "name:en"], ["get", "name:latin"], ["get", "name"]];
  const layers = style.layers as unknown as AnyLayer[];
  for (const l of layers) {
    if (l.id.toLowerCase().startsWith("boundary")) {
      l.layout = { ...(l.layout ?? {}), visibility: "none" };
      continue;
    }
    if (l.type === "symbol" && l.layout && JSON.stringify(l.layout["text-field"] ?? "").includes("name")) {
      l.layout["text-field"] = textField;
    }
    if (theme === "dark") darken(l);
  }
  return style;
}
