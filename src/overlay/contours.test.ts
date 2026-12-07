import { describe, expect, it } from "vitest";
import { buildContours, insideLines, polygonsFrom, signedArea, traceRings, type GeoBox, type Ring } from "./contours";
import { resampleMonotone, upsampleMonotone } from "./interp";

describe("monotone resampling", () => {
  it("keeps grid values exactly and never overshoots or goes negative", () => {
    // A sharp wet patch next to dry cells: the case where Catmull-Rom rings
    const nx = 6;
    const ny = 5;
    const f = new Float32Array(nx * ny);
    f[2 * nx + 2] = 10;
    f[2 * nx + 3] = 9;
    f[1 * nx + 2] = 0.4;
    const up = upsampleMonotone(f, nx, ny, 4);
    const NX = (nx - 1) * 4 + 1;
    expect(up.length).toBe(NX * ((ny - 1) * 4 + 1));
    for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) expect(up[y * 4 * NX + x * 4]).toBeCloseTo(f[y * nx + x], 5);
    let min = Infinity;
    let max = -Infinity;
    for (const v of up) {
      min = Math.min(min, v);
      max = Math.max(max, v);
    }
    expect(min).toBeGreaterThanOrEqual(0);
    expect(max).toBeLessThanOrEqual(10 + 1e-5);
  });

  it("is monotone between two grid values along an axis", () => {
    const row = [0, 0, 1, 5, 6, 6];
    const xs = Array.from({ length: 51 }, (_, i) => i / 10);
    const out = resampleMonotone(row, 6, 1, xs, [0]);
    for (let i = 1; i < out.length; i++) expect(out[i]).toBeGreaterThanOrEqual(out[i - 1] - 1e-6);
  });

  it("treats missing values as zero and clamps positions to the grid", () => {
    const out = resampleMonotone([NaN, 2, 2, 2], 2, 2, [-1, 0, 5], [0]);
    expect(Array.from(out)).toEqual([0, 0, 2]);
  });
});

const box = (nx: number, ny: number): GeoBox => ({ west: 0, north: 10, dx: 1, dy: 1, nx, ny });

describe("traceRings", () => {
  it("draws one counter-clockwise ring around a single wet cell, halfway to the dry neighbours", () => {
    const f = new Float32Array(9);
    f[4] = 2; // centre of a 3x3 grid, at lon 1, lat 9
    const rings = traceRings(f, box(3, 3), 1);
    expect(rings).toHaveLength(1);
    const r = rings[0];
    expect(r[0]).toEqual(r[r.length - 1]);
    expect(signedArea(r)).toBeGreaterThan(0);
    const xs = r.map((p) => p[0]);
    const ys = r.map((p) => p[1]);
    expect(Math.min(...xs)).toBeCloseTo(0.5);
    expect(Math.max(...xs)).toBeCloseTo(1.5);
    expect(Math.min(...ys)).toBeCloseTo(8.5);
    expect(Math.max(...ys)).toBeCloseTo(9.5);
  });

  it("makes a clockwise hole for a dry cell inside a wet area", () => {
    const f = new Float32Array(25).fill(3);
    f[12] = 0;
    const rings = traceRings(f, box(5, 5), 1);
    expect(rings).toHaveLength(2);
    const areas = rings.map(signedArea).sort((a, b) => a - b);
    expect(areas[0]).toBeLessThan(0);
    expect(areas[1]).toBeGreaterThan(0);
  });

  it("closes rings for areas touching the domain edge, just outside it", () => {
    const f = new Float32Array(9).fill(5);
    const rings = traceRings(f, box(3, 3), 1);
    expect(rings).toHaveLength(1);
    const xs = rings[0].map((p) => p[0]);
    expect(Math.min(...xs)).toBeLessThan(0);
    expect(Math.min(...xs)).toBeGreaterThan(-1);
  });

  it("separates the two wet corners of a saddle when the centre is dry", () => {
    const f = [2, 0, 0, 2];
    expect(traceRings(f, box(2, 2), 1.5)).toHaveLength(2);
    expect(traceRings(f, box(2, 2), 0.5)).toHaveLength(1); // centre mean 1 >= 0.5: joined
  });
});

describe("polygonsFrom", () => {
  it("gives each hole to the smallest outer ring that contains it", () => {
    const sq = (x0: number, y0: number, s: number): Ring => [
      [x0, y0],
      [x0 + s, y0],
      [x0 + s, y0 + s],
      [x0, y0 + s],
      [x0, y0],
    ];
    const big = sq(0, 0, 10);
    const small = sq(2, 2, 4);
    const hole = sq(3, 3, 1).reverse();
    const polys = polygonsFrom([big, small], [hole]);
    const owner = polys.find((p) => p[0] === small)!;
    expect(owner).toHaveLength(2);
    expect(polys.find((p) => p[0] === big)).toHaveLength(1);
  });
});

describe("buildContours", () => {
  it("builds nested bands: the band below a peak has the higher band cut out as a hole", () => {
    const nx = 9;
    const f = new Float32Array(nx * nx);
    for (let y = 0; y < nx; y++) for (let x = 0; x < nx; x++) f[y * nx + x] = Math.max(0, 8 - Math.hypot(x - 4, y - 4) * 2);
    const fc = buildContours(f, box(nx, nx), {
      thresholds: [1, 4],
      bands: [{ fill: "#111111" }, { fill: "#222222" }],
      factor: 4,
    });
    const polys = fc.features.filter((x) => x.geometry.type === "MultiPolygon");
    const lines = fc.features.filter((x) => x.geometry.type === "MultiLineString");
    expect(polys).toHaveLength(2);
    expect(lines).toHaveLength(2);
    const low = polys[0].geometry.coordinates as number[][][][];
    expect(low).toHaveLength(1);
    expect(low[0]).toHaveLength(2); // outer ring + the 4-band hole
    expect(signedArea(low[0][0] as Ring)).toBeGreaterThan(0);
    expect(signedArea(low[0][1] as Ring)).toBeLessThan(0);
    // The lower band's area is the difference of the two "at least" areas
    const a1 = signedArea(low[0][0] as Ring) + signedArea(low[0][1] as Ring);
    const hi = polys[1].geometry.coordinates as number[][][][];
    expect(a1).toBeCloseTo(signedArea(low[0][0] as Ring) - signedArea(hi[0][0] as Ring), 6);
    // Circle of radius 3.5 (value 1) and 2 (value 4): areas close to pi r^2
    expect(signedArea(low[0][0] as Ring)).toBeCloseTo(Math.PI * 3.5 * 3.5, 0);
    expect(signedArea(hi[0][0] as Ring)).toBeCloseTo(Math.PI * 4, 0);
  });

  it("returns nothing for a dry field", () => {
    const fc = buildContours(new Float32Array(16), box(4, 4), { thresholds: [0.5], bands: [{ fill: "#000000" }] });
    expect(fc.features).toHaveLength(0);
  });
});

describe("insideLines", () => {
  it("drops the part of a contour that runs outside the data domain", () => {
    const f = new Float32Array(9).fill(5); // wet everywhere: the only ring runs just outside the grid
    const b = box(3, 3);
    expect(insideLines(traceRings(f, b, 1), b)).toHaveLength(0);
    const g = new Float32Array(25);
    g[12] = 3; // an island well inside: kept whole
    const b5 = box(5, 5);
    const lines = insideLines(traceRings(g, b5, 1), b5);
    expect(lines).toHaveLength(1);
    expect(lines[0][0]).toEqual(lines[0][lines[0].length - 1]);
  });
});
