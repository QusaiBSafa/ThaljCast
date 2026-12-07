import type { TcfGrid } from "./tcf";

/** Bilinear sample of a grid field at (lon, lat). Returns NaN outside the grid or on missing cells. */
export function sampleBilinear(field: Float32Array, g: TcfGrid, lon: number, lat: number): number {
  const fx = (lon - g.lon0) / g.dlon;
  const fy = (lat - g.lat0) / g.dlat;
  if (fx < 0 || fy < 0 || fx > g.nx - 1 || fy > g.ny - 1) return NaN;
  const x0 = Math.min(Math.floor(fx), g.nx - 2 < 0 ? 0 : g.nx - 2);
  const y0 = Math.min(Math.floor(fy), g.ny - 2 < 0 ? 0 : g.ny - 2);
  const tx = fx - x0;
  const ty = fy - y0;
  const x1 = Math.min(x0 + 1, g.nx - 1);
  const y1 = Math.min(y0 + 1, g.ny - 1);
  const a = field[y0 * g.nx + x0];
  const b = field[y0 * g.nx + x1];
  const c = field[y1 * g.nx + x0];
  const d = field[y1 * g.nx + x1];
  const top = a + (b - a) * tx;
  const bot = c + (d - c) * tx;
  return top + (bot - top) * ty;
}

/** Longitude/latitude bounds covered by a grid (cell centres at the edges). */
export function gridBounds(g: TcfGrid): { west: number; east: number; north: number; south: number } {
  return {
    west: g.lon0,
    east: g.lon0 + g.dlon * (g.nx - 1),
    north: g.lat0,
    south: g.lat0 + g.dlat * (g.ny - 1),
  };
}

export function mercY(latDeg: number): number {
  const phi = (latDeg * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + phi / 2));
}

export function invMercY(y: number): number {
  return ((2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180) / Math.PI;
}

/** Ray-casting point-in-polygon. Ring is [lon, lat][] (closed or open). */
export function pointInRing(lon: number, lat: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Approximate polygon area in km² (equirectangular projection around the centroid latitude). */
export function ringAreaKm2(ring: [number, number][]): number {
  if (ring.length < 3) return 0;
  const lat0 = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  const kx = 111.320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110.574;
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j][0] * kx * (ring[i][1] * ky) - ring[i][0] * kx * (ring[j][1] * ky);
  }
  return Math.abs(a) / 2;
}
