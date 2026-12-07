/**
 * Vector isobands for the forecast overlay.
 *
 * The field is first upsampled with a monotone cubic (see interp.ts), then traced with marching
 * squares into closed rings for each threshold. Rings at one threshold enclose the area where the
 * field is >= that threshold; a band is the area between two consecutive thresholds. The result is
 * GeoJSON that MapLibre draws with its own anti-aliasing, so edges stay crisp at every zoom and
 * device pixel ratio, unlike a fixed-size raster that blurs when zoomed in.
 *
 * Orientation follows RFC 7946 (outer rings counter-clockwise, holes clockwise), and each Polygon
 * lists its outer ring first and then its holes, which is what MapLibre's ring classifier expects.
 */
import { upsampleMonotone } from "./interp";

export type Ring = [number, number][];

export interface GeoBox {
  west: number;
  north: number;
  /** Degrees per column (positive, eastwards). */
  dx: number;
  /** Degrees per row (positive, southwards). */
  dy: number;
  nx: number;
  ny: number;
}

/**
 * Closed rings (first point repeated at the end) around the area where field >= thr.
 * The grid is surrounded by an implicit border of zeros, so every ring closes; where a wet area
 * reaches the domain edge the ring closes just outside it.
 */
export function traceRings(field: ArrayLike<number>, box: GeoBox, thr: number): Ring[] {
  const { nx, ny } = box;
  // Padded copy: outside the grid counts as 0 (thresholds are > 0), so rings close at most one cell
  // beyond the edge and rings of different thresholds never share an edge segment.
  const W = nx + 2;
  const H = ny + 2;
  const v = new Float32Array(W * H);
  const inside = new Uint8Array(W * H);
  let any = false;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const val = field[y * nx + x];
      const k = (y + 1) * W + x + 1;
      v[k] = Number.isFinite(val) ? val : 0;
      if (v[k] >= thr) {
        inside[k] = 1;
        any = true;
      }
    }
  }
  if (!any) return [];

  // Edge keys: node index k (padded) * 2, +0 for the edge to the right of k, +1 for the edge below k.
  // next[key] = key of the next crossing along the ring, or -1.
  const next = new Int32Array(W * H * 2).fill(-1);
  const starts: number[] = [];
  const ks = [0, 0, 0, 0];
  const ex = [false, false, false, false];
  for (let y = 0; y < H - 1; y++) {
    for (let x = 0; x < W - 1; x++) {
      const tl = y * W + x;
      const tr = tl + 1;
      const bl = tl + W;
      const br = bl + 1;
      const a = inside[tl];
      const b = inside[tr];
      const c = inside[br];
      const d = inside[bl];
      if (a === b && b === c && c === d) continue;
      // Walk the cell clockwise in grid space (y down): top, right, bottom, left. Record each
      // crossing and whether the walk leaves the inside there ("exit").
      let n = 0;
      if (a !== b) { ks[n] = tl * 2; ex[n++] = a === 1; }
      if (b !== c) { ks[n] = tr * 2 + 1; ex[n++] = b === 1; }
      if (c !== d) { ks[n] = bl * 2; ex[n++] = c === 1; }
      if (d !== a) { ks[n] = tl * 2 + 1; ex[n++] = d === 1; }
      // Segments run from an exit crossing to an entry crossing, so every ring has the same
      // orientation relative to the inside. In a saddle (4 crossings) the cell-centre mean decides
      // whether the two inside corners connect.
      const centreInside = n === 4 && (v[tl] + v[tr] + v[br] + v[bl]) / 4 >= thr;
      for (let i = 0; i < n; i++) {
        if (!ex[i]) continue;
        const j = n === 2 ? 1 - i : centreInside ? (i + 1) % 4 : (i + 3) % 4;
        next[ks[i]] = ks[j];
        starts.push(ks[i]);
      }
    }
  }

  const x0 = box.west - box.dx; // padded column 0 is one cell west of the grid
  const y0 = box.north + box.dy;
  const pointOf = (key: number): [number, number] => {
    const k = key >> 1;
    const k2 = key & 1 ? k + W : k + 1;
    const t = Math.min(1, Math.max(0, (thr - v[k]) / (v[k2] - v[k])));
    const px = (k % W) + (key & 1 ? 0 : t);
    const py = Math.floor(k / W) + (key & 1 ? t : 0);
    return [x0 + px * box.dx, y0 - py * box.dy];
  };

  const rings: Ring[] = [];
  for (const start of starts) {
    if (next[start] < 0) continue; // already used
    const ring: Ring = [];
    let k = start;
    while (k >= 0) {
      const nk = next[k];
      next[k] = -1;
      const p = pointOf(k);
      const last = ring[ring.length - 1];
      if (!last || last[0] !== p[0] || last[1] !== p[1]) ring.push(p);
      k = nk;
    }
    if (ring.length >= 3) {
      ring.push([ring[0][0], ring[0][1]]);
      // The walk keeps the inside on the left in grid space (y down), i.e. on the right in lon/lat;
      // reverse so outer rings are counter-clockwise and holes clockwise (RFC 7946).
      rings.push(ring.reverse());
    }
  }
  return rings;
}

/** Shoelace signed area in degrees²; positive for counter-clockwise rings. */
export function signedArea(r: Ring): number {
  let a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]);
  return a / 2;
}

function contains(r: Ring, p: [number, number]): boolean {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i];
    const [xj, yj] = r[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

interface Bbox {
  w: number;
  s: number;
  e: number;
  n: number;
}
function bbox(r: Ring): Bbox {
  const b = { w: Infinity, s: Infinity, e: -Infinity, n: -Infinity };
  for (const [x, y] of r) {
    if (x < b.w) b.w = x;
    if (x > b.e) b.e = x;
    if (y < b.s) b.s = y;
    if (y > b.n) b.n = y;
  }
  return b;
}

/** Groups non-crossing rings into polygons: each hole goes to the smallest outer ring around it. */
export function polygonsFrom(outers: Ring[], holes: Ring[]): Ring[][] {
  const polys = outers.map((r) => ({ ring: r, area: Math.abs(signedArea(r)), box: bbox(r), holes: [] as Ring[] }));
  polys.sort((a, b) => a.area - b.area);
  for (const h of holes) {
    // A point strictly inside the hole's edge: midpoint of its first segment works for non-crossing rings
    const p: [number, number] = [(h[0][0] + h[1][0]) / 2, (h[0][1] + h[1][1]) / 2];
    const owner = polys.find((o) => p[0] >= o.box.w && p[0] <= o.box.e && p[1] >= o.box.s && p[1] <= o.box.n && contains(o.ring, p));
    owner?.holes.push(h);
  }
  return polys.map((o) => [o.ring, ...o.holes]);
}

const reversed = (r: Ring): Ring => r.slice().reverse();

/**
 * Contour lines without the pieces that run just outside the data domain (where a wet area is cut
 * off by the domain edge), so the edge of the data is not drawn as if it were the edge of the snow.
 */
export function insideLines(rings: Ring[], box: GeoBox): [number, number][][] {
  const e = 1e-9;
  const west = box.west - e;
  const east = box.west + (box.nx - 1) * box.dx + e;
  const north = box.north + e;
  const south = box.north - (box.ny - 1) * box.dy - e;
  const out = (p: [number, number]) => p[0] < west || p[0] > east || p[1] > north || p[1] < south;
  const lines: [number, number][][] = [];
  for (const r of rings) {
    let cur: [number, number][] = [];
    for (let i = 0; i < r.length; i++) {
      if (out(r[i])) {
        if (cur.length) cur.push(r[i]); // keep the segment that crosses the edge
        if (cur.length >= 2) lines.push(cur);
        cur = [];
        continue;
      }
      if (!cur.length && i > 0) cur.push(r[i - 1]);
      cur.push(r[i]);
    }
    if (cur.length >= 2) lines.push(cur);
  }
  // A ring fully inside starts and ends at the same point: one closed line, nothing to merge.
  return lines;
}

export interface BandStyle {
  /** Fill colour per band (hex). */
  fill: string;
  /** Pattern image id for the band, if hatched. */
  pattern?: string;
}

export interface ContourOptions {
  thresholds: number[];
  bands: BandStyle[];
  /** Upsampling factor before tracing. 8 gives ~3 km vertices on a 0.25 degree grid. */
  factor?: number;
}

export interface ContourFeatureProps {
  band: number;
  fill: string;
  pattern: string;
  /** Lines only: the threshold index whose edge this is. */
  level?: number;
  /** Styling added by vectorLayer.ts: opacity, line colour, line width. */
  op?: number;
  lc?: string;
  lw?: number;
}

export type ContourCollection = GeoJSON.FeatureCollection<GeoJSON.MultiPolygon | GeoJSON.MultiLineString, ContourFeatureProps>;

/**
 * Builds the overlay as GeoJSON: one MultiPolygon per band (area between threshold i and i+1) and
 * one MultiLineString per threshold (its contour line). Field is on the regular grid `box`.
 */
export function buildContours(field: ArrayLike<number>, box: GeoBox, opts: ContourOptions): ContourCollection {
  const f = Math.max(1, Math.round(opts.factor ?? 8));
  const fine = f === 1 ? field : upsampleMonotone(field, box.nx, box.ny, f);
  const fbox: GeoBox = { west: box.west, north: box.north, dx: box.dx / f, dy: box.dy / f, nx: (box.nx - 1) * f + 1, ny: (box.ny - 1) * f + 1 };
  const levels = opts.thresholds.map((t) => {
    const rings = traceRings(fine, fbox, t);
    const outers: Ring[] = [];
    const holes: Ring[] = [];
    for (const r of rings) (signedArea(r) > 0 ? outers : holes).push(r);
    return { rings, outers, holes };
  });
  const features: ContourCollection["features"] = [];
  for (let i = 0; i < levels.length; i++) {
    const lo = levels[i];
    if (!lo.rings.length) continue;
    const hi = levels[i + 1];
    const outers = hi ? [...lo.outers, ...hi.holes.map(reversed)] : lo.outers;
    const holes = hi ? [...lo.holes, ...hi.outers.map(reversed)] : lo.holes;
    const style = opts.bands[i] ?? opts.bands[opts.bands.length - 1];
    const polys = polygonsFrom(outers, holes);
    if (polys.length) {
      features.push({
        type: "Feature",
        properties: { band: i, fill: style.fill, pattern: style.pattern ?? "" },
        geometry: { type: "MultiPolygon", coordinates: polys },
      });
    }
    features.push({
      type: "Feature",
      properties: { band: i, fill: style.fill, pattern: style.pattern ?? "", level: i },
      geometry: { type: "MultiLineString", coordinates: insideLines(lo.rings, box) },
    });
  }
  return { type: "FeatureCollection", features };
}
