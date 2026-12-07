import { pointInRing, ringAreaKm2 } from "@/lib/grid";
import { sampleMonotoneAt } from "@/overlay/interp";
import type { Layer } from "@/overlay/palette";
import type { ModelStore } from "./store";

export interface AreaResult {
  series: { ms: number; v: number; hour: number }[];
  /** Sum of the area-average over the window. */
  total: number;
  peak: { ms: number; v: number } | null;
  /** Largest per-cell total inside the area. */
  maxCell: number;
  areaKm2: number;
}

/**
 * Area-average of one layer over a drawn ring, for steps fromIdx..toIdx inclusive.
 * Returns null while the needed data is not loaded. A ring smaller than a grid cell
 * is represented by the value at its centre.
 */
export function summarizeArea(
  store: ModelStore,
  ring: [number, number][],
  layer: Layer,
  fromIdx: number,
  toIdx: number,
): AreaResult | null {
  const g = store.fineGrid;
  if (!g) return null;
  const cells: number[] = [];
  for (let y = 0; y < g.ny; y++) {
    const lat = g.lat0 + g.dlat * y;
    for (let x = 0; x < g.nx; x++) {
      if (pointInRing(g.lon0 + g.dlon * x, lat, ring)) cells.push(y * g.nx + x);
    }
  }
  const cLon = ring.reduce((s, p) => s + p[0], 0) / ring.length;
  const cLat = ring.reduce((s, p) => s + p[1], 0) / ring.length;

  const series: AreaResult["series"] = [];
  const cellTotals = new Float32Array(cells.length);
  let total = 0;
  let peak: AreaResult["peak"] = null;
  for (let k = fromIdx; k <= toIdx; k++) {
    const v = store.layerValues(k, layer);
    if (!v) return null;
    let avg: number;
    if (cells.length) {
      let sum = 0;
      let n = 0;
      cells.forEach((c, j) => {
        if (Number.isFinite(v[c])) {
          sum += v[c];
          n++;
          cellTotals[j] += v[c];
        }
      });
      avg = n ? sum / n : 0;
    } else {
      const s = sampleMonotoneAt(v, g, cLon, cLat);
      avg = Number.isFinite(s) ? s : 0;
    }
    const step = store.steps[k];
    series.push({ ms: step.ms, v: avg, hour: step.hour });
    total += avg;
    if (!peak || avg > peak.v) peak = { ms: step.ms, v: avg };
  }
  let maxCell = 0;
  for (const t of cellTotals) if (t > maxCell) maxCell = t;
  if (!cells.length) maxCell = total;
  return { series, total, peak: peak && peak.v > 0 ? peak : null, maxCell, areaKm2: ringAreaKm2(ring) };
}
