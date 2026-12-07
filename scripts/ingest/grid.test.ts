import { describe, expect, it } from "vitest";
import { gridPoints, makeGrid, splitBatches } from "./grid";

describe("grid generation", () => {
  it("grid A: 0.25 degrees, 39 x 31 = 1,209 points", () => {
    const grid = makeGrid(0.25);
    expect([grid.ny, grid.nx]).toEqual([39, 31]);
    expect(gridPoints(grid)).toHaveLength(1209);
  });

  it("grid B: 0.5 degrees, 20 x 16 = 320 points", () => {
    const grid = makeGrid(0.5);
    expect([grid.ny, grid.nx]).toEqual([20, 16]);
    expect(gridPoints(grid)).toHaveLength(320);
  });

  it("starts at the north-west corner and runs west to east, then north to south", () => {
    const grid = makeGrid(0.25);
    const pts = gridPoints(grid);
    expect(pts[0]).toEqual({ lat: 37, lon: 32.5 });
    expect(pts[1]).toEqual({ lat: 37, lon: 32.75 });
    expect(pts[grid.nx - 1]).toEqual({ lat: 37, lon: 40 });
    expect(pts[grid.nx]).toEqual({ lat: 36.75, lon: 32.5 });
    expect(pts[pts.length - 1]).toEqual({ lat: 27.5, lon: 40 });
  });

  it("has strictly decreasing latitude per row and the declared steps", () => {
    const grid = makeGrid(0.5);
    const pts = gridPoints(grid);
    expect(grid.dlat).toBe(-0.5);
    expect(grid.dlon).toBe(0.5);
    for (let iy = 1; iy < grid.ny; iy++) {
      expect(pts[iy * grid.nx].lat).toBeLessThan(pts[(iy - 1) * grid.nx].lat);
    }
  });
});

describe("splitBatches", () => {
  it("splits 1,209 points into batches of at most 250", () => {
    const sizes = splitBatches(gridPoints(makeGrid(0.25)), 250).map((b) => b.length);
    expect(sizes).toEqual([250, 250, 250, 250, 209]);
  });

  it("splits 320 points into 250 + 70", () => {
    expect(splitBatches(gridPoints(makeGrid(0.5)), 250).map((b) => b.length)).toEqual([250, 70]);
  });

  it("keeps order and handles empty input", () => {
    expect(splitBatches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(splitBatches([], 250)).toEqual([]);
  });

  it("rejects a batch size below 1", () => {
    expect(() => splitBatches([1], 0)).toThrow();
  });
});
