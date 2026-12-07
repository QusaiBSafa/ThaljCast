import { describe, expect, it } from "vitest";
import { encodeTcf, parseTcf, TCF_MISSING } from "./tcf";
import { pointInRing, ringAreaKm2, sampleBilinear, mercY, invMercY } from "./grid";

const grid = { lat0: 37, lon0: 32.5, dlat: -0.25, dlon: 0.25, ny: 3, nx: 4 };

describe("TCF", () => {
  it("round-trips values within quantisation error and keeps missing cells", () => {
    const a = Float32Array.from([0, 0.1, 1.234, 5, 12.3, 99.9, NaN, 0.05, 2, 3, 4, 5]);
    const b = Float32Array.from({ length: 12 }, (_, i) => 1000 + i * 37);
    const bytes = encodeTcf({
      grid,
      times: ["2026-12-07T03:00Z"],
      vars: [
        { spec: { name: "precip", unit: "mm", scale: 0.1, offset: 0, accum: "step" }, data: [a] },
        { spec: { name: "frzlvl", unit: "m", scale: 10, offset: -500 }, data: [b] },
      ],
    });
    const f = parseTcf(bytes);
    expect(f.times).toEqual(["2026-12-07T03:00Z"]);
    expect(f.header.grid).toEqual(grid);
    const pa = f.get("precip", 0);
    for (let i = 0; i < 12; i++) {
      if (Number.isNaN(a[i])) expect(pa[i]).toBeNaN();
      else expect(Math.abs(pa[i] - a[i])).toBeLessThanOrEqual(0.05 + 1e-6);
    }
    const pb = f.get("frzlvl", 0);
    for (let i = 0; i < 12; i++) expect(Math.abs(pb[i] - b[i])).toBeLessThanOrEqual(5 + 1e-6);
  });

  it("clamps out-of-range values and never produces the missing marker for finite input", () => {
    const bytes = encodeTcf({
      grid: { ...grid, ny: 1, nx: 2 },
      times: ["t"],
      vars: [{ spec: { name: "x", unit: "u", scale: 1, offset: 0 }, data: [Float32Array.from([-5, 1e9])] }],
    });
    const x = parseTcf(bytes).get("x", 0);
    expect(x[0]).toBe(0);
    expect(x[1]).toBe(TCF_MISSING - 1);
  });

  it("works when the byte array has an odd byteOffset (a view into a larger buffer)", () => {
    const bytes = encodeTcf({
      grid: { ...grid, ny: 1, nx: 3 },
      times: ["t1", "t2"],
      vars: [
        { spec: { name: "x", unit: "u", scale: 1, offset: 0 }, data: [Float32Array.from([1, 2, 3]), Float32Array.from([4, 5, 6])] },
      ],
    });
    const holder = new Uint8Array(bytes.length + 3);
    holder.set(bytes, 3);
    const f = parseTcf(holder.subarray(3));
    expect(Array.from(f.get("x", 1))).toEqual([4, 5, 6]);
  });

  it("rejects bad magic, truncated files and unknown variables", () => {
    expect(() => parseTcf(new Uint8Array(16))).toThrow(/magic/);
    const bytes = encodeTcf({
      grid: { ...grid, ny: 1, nx: 1 },
      times: ["t"],
      vars: [{ spec: { name: "x", unit: "u", scale: 1, offset: 0 }, data: [Float32Array.from([1])] }],
    });
    expect(() => parseTcf(bytes.subarray(0, bytes.length - 1))).toThrow(/truncated/);
    expect(() => parseTcf(bytes).get("nope", 0)).toThrow(/no variable/);
    expect(() => parseTcf(bytes).get("x", 3)).toThrow(/out of range/);
  });
});

describe("grid helpers", () => {
  const g = { lat0: 10, lon0: 0, dlat: -1, dlon: 1, ny: 2, nx: 2 };
  // row 0 = lat 10, row 1 = lat 9
  const field = Float32Array.from([0, 10, 20, 30]);

  it("bilinear samples interior points and corners", () => {
    expect(sampleBilinear(field, g, 0, 10)).toBe(0);
    expect(sampleBilinear(field, g, 1, 9)).toBe(30);
    expect(sampleBilinear(field, g, 0.5, 9.5)).toBe(15);
  });

  it("returns NaN outside the grid and propagates missing cells", () => {
    expect(sampleBilinear(field, g, -0.1, 10)).toBeNaN();
    expect(sampleBilinear(field, g, 0.5, 8.9)).toBeNaN();
    expect(sampleBilinear(Float32Array.from([NaN, 1, 1, 1]), g, 0.5, 9.5)).toBeNaN();
  });

  it("point in ring and area", () => {
    const sq: [number, number][] = [[35, 31], [36, 31], [36, 32], [35, 32]];
    expect(pointInRing(35.5, 31.5, sq)).toBe(true);
    expect(pointInRing(36.5, 31.5, sq)).toBe(false);
    // one degree square near lat 31.5: about 111.3*cos(31.5°) x 110.6 km
    expect(ringAreaKm2(sq)).toBeGreaterThan(10000);
    expect(ringAreaKm2(sq)).toBeLessThan(11000);
  });

  it("mercator helpers invert each other", () => {
    for (const lat of [-60, 0, 31.5, 70]) expect(invMercY(mercY(lat))).toBeCloseTo(lat, 8);
  });
});
