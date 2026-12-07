import type { TcfGrid } from "../../src/lib/tcf";

export const DOMAIN = { lat: [27.5, 37.0] as [number, number], lon: [32.5, 40.0] as [number, number] };

export interface Point {
  lat: number;
  lon: number;
}

/** Regular grid over DOMAIN. Row 0 is the northern edge, rows run north to south. */
export function makeGrid(step: number): TcfGrid {
  const ny = Math.round((DOMAIN.lat[1] - DOMAIN.lat[0]) / step) + 1;
  const nx = Math.round((DOMAIN.lon[1] - DOMAIN.lon[0]) / step) + 1;
  return { lat0: DOMAIN.lat[1], lon0: DOMAIN.lon[0], dlat: -step, dlon: step, ny, nx };
}

/** Grid points in TCF order: row-major, north to south, west to east. */
export function gridPoints(grid: TcfGrid): Point[] {
  const points: Point[] = [];
  for (let iy = 0; iy < grid.ny; iy++) {
    for (let ix = 0; ix < grid.nx; ix++) {
      points.push({ lat: round2(grid.lat0 + grid.dlat * iy), lon: round2(grid.lon0 + grid.dlon * ix) });
    }
  }
  return points;
}

export function splitBatches<T>(items: readonly T[], maxSize: number): T[][] {
  if (maxSize < 1) throw new Error("maxSize must be at least 1");
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += maxSize) batches.push(items.slice(i, i + maxSize));
  return batches;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
