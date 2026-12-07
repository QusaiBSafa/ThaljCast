/**
 * The forecast overlay as MapLibre vector layers (see contours.ts for how the bands are built).
 *
 * Layers, all inserted below the first basemap label so place names stay on top:
 *   tc-fill   solid band fills (days 1-7)
 *   tc-hatch  hatched band fills (days 8-15, "less certain")
 *   tc-line   contour lines: a darker edge at the lowest threshold, a faint line between bands
 *   tc-dash   dashed contour lines for the hatched style
 * Fills are drawn without MapLibre's fill anti-aliasing: neighbouring bands then tile exactly (no
 * hairline seams), and the anti-aliased contour lines on top give every edge a smooth finish.
 */
import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import type { TcfGrid } from "@/lib/tcf";
import { buildContours, type ContourCollection } from "./contours";
import { hexToRgb } from "./palette";

export const SRC = "tc-field";
const FILL = "tc-fill";
const HATCH = "tc-hatch";
const LINE = "tc-line";
const DASH = "tc-dash";
export const VECTOR_LAYERS = [FILL, HATCH, LINE, DASH];

export interface OverlayStyle {
  thresholds: number[];
  colors: string[];
  alpha: number;
  uncertain: boolean;
}

/** Upsampling before contouring. 8 on a 0.25 degree grid gives vertices about 3 km apart. */
const FACTOR = 8;

function darker(hex: string): string {
  const [r, g, b] = hexToRgb(hex);
  const h = (v: number) => Math.round(v).toString(16).padStart(2, "0");
  return `#${h(r * 0.62)}${h(g * 0.62)}${h(b * 0.72)}`;
}

export const hatchId = (hex: string) => `tc-hatch-${hex.slice(1)}`;

/** Diagonal hatch: the band colour with lighter stripes, tiling seamlessly every 12 px. */
export function hatchImage(hex: string): { width: number; height: number; data: Uint8Array } {
  const S = 12;
  const [r, g, b] = hexToRgb(hex);
  const data = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const o = (y * S + x) * 4;
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = (x + y) % S < 3 ? 110 : 255;
    }
  }
  return { width: S, height: S, data };
}

/**
 * Contours for one field on a TCF grid. Days 8-15 collapse to two classes ("possible" from the
 * lowest threshold, "likely heavy" from the 4th), drawn hatched with lighter opacity.
 */
export function overlayData(field: ArrayLike<number>, grid: TcfGrid, s: OverlayStyle): ContourCollection {
  const th = s.uncertain ? [s.thresholds[0], s.thresholds[3]] : s.thresholds;
  const cols = s.uncertain ? [s.colors[1], s.colors[3]] : s.colors;
  const fc = buildContours(
    field,
    { west: grid.lon0, north: grid.lat0, dx: grid.dlon, dy: -grid.dlat, nx: grid.nx, ny: grid.ny },
    { thresholds: th, bands: cols.map((c) => ({ fill: c, pattern: s.uncertain ? hatchId(c) : undefined })), factor: FACTOR },
  );
  for (const f of fc.features) {
    const p = f.properties;
    const band = p.band;
    if (f.geometry.type === "MultiPolygon") {
      p.op = s.uncertain ? s.alpha * (band === 1 ? 0.62 : 0.42) : s.alpha;
    } else {
      p.lc = band === 0 ? darker(p.fill) : p.fill;
      p.lw = band === 0 ? 1.1 : 0.7;
      p.op = band === 0 ? Math.min(1, s.alpha + 0.15) : s.alpha * 0.8;
    }
  }
  return fc;
}

/** Adds or updates the overlay. Call again after a style change (layers and images are reset). */
export function applyVectorOverlay(map: MapLibreMap, data: ContourCollection | null, colors: string[]): void {
  for (const c of colors) {
    const id = hatchId(c);
    if (!map.hasImage(id)) map.addImage(id, hatchImage(c), { pixelRatio: 1 });
  }
  const empty: ContourCollection = { type: "FeatureCollection", features: [] };
  const src = map.getSource(SRC) as GeoJSONSource | undefined;
  if (src) src.setData(data ?? empty);
  else map.addSource(SRC, { type: "geojson", data: data ?? empty, tolerance: 0.2, maxzoom: 10, buffer: 64 });
  if (map.getLayer(FILL)) return;
  const before = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  const poly = ["==", ["geometry-type"], "Polygon"];
  const line = ["==", ["geometry-type"], "LineString"];
  const hatched = ["!=", ["get", "pattern"], ""];
  const solid = ["==", ["get", "pattern"], ""];
  map.addLayer(
    {
      id: FILL,
      type: "fill",
      source: SRC,
      filter: ["all", poly, solid] as never,
      paint: { "fill-color": ["get", "fill"], "fill-opacity": ["get", "op"], "fill-antialias": false },
    },
    before,
  );
  map.addLayer(
    {
      id: HATCH,
      type: "fill",
      source: SRC,
      filter: ["all", poly, hatched] as never,
      paint: { "fill-pattern": ["get", "pattern"], "fill-opacity": ["get", "op"], "fill-antialias": false },
    },
    before,
  );
  map.addLayer(
    {
      id: LINE,
      type: "line",
      source: SRC,
      filter: ["all", line, solid] as never,
      layout: { "line-join": "round" },
      paint: { "line-color": ["get", "lc"], "line-width": ["get", "lw"], "line-opacity": ["get", "op"] },
    },
    before,
  );
  map.addLayer(
    {
      id: DASH,
      type: "line",
      source: SRC,
      filter: ["all", line, hatched] as never,
      paint: { "line-color": ["get", "lc"], "line-width": ["get", "lw"], "line-opacity": ["get", "op"], "line-dasharray": [3, 2] },
    },
    before,
  );
}

export function removeVectorOverlay(map: MapLibreMap): void {
  for (const id of VECTOR_LAYERS) if (map.getLayer(id)) map.removeLayer(id);
  if (map.getSource(SRC)) map.removeSource(SRC);
}
