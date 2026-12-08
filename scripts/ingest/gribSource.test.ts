import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHUNKS } from "./build";
import { sumBuckets } from "./aggregate";
import { makeGrid } from "./grid";
import { chunkCells, derivePoints, gribPointSource, loadGribRun, nativePrecipHours, requiredLevelHours, validateRun, type GribMeta, type GribRun } from "./gribSource";
import { getModel } from "./openmeteo";
import { writeGribFixture } from "./gribFixture";

/** An in-memory run on a tiny 2x3 grid (6 cells). `acc(name, hour, cell)` gives the stored value. */
function memRun(
  model: "ecmwf" | "gfs",
  hours: Record<string, number[]>,
  value: (name: string, hour: number, cell: number) => number,
  units: Record<string, string> = {},
): GribRun {
  const vars: GribMeta["vars"] = {};
  for (const [name, hs] of Object.entries(hours)) vars[name] = { unit: units[name] ?? (name.startsWith("t") ? "C" : name.startsWith("gh") ? "m" : "mm"), hours: hs };
  return {
    meta: { format: 1, model, run: "2026-12-07T00:00Z", availableAt: "2026-12-07T06:00Z", grid: { lat0: 37, lon0: 32.5, dlat: -0.25, dlon: 0.25, ny: 2, nx: 3 }, vars, offsets: {} },
    field: (name, hour) => Float32Array.from({ length: 6 }, (_, c) => value(name, hour, c)),
  };
}

const CELLS = [0, 1, 2, 3, 4, 5];
const LEVELS = { t1000: [3, 6], t925: [3, 6], t850: [3, 6], t700: [3, 6], gh1000: [3, 6], gh925: [3, 6], gh850: [3, 6], gh700: [3, 6] };
const T: Record<string, number> = { t1000: 8, t925: 4, t850: -4, t700: -12 };
const Z: Record<string, number> = { gh1000: 110, gh925: 760, gh850: 1470, gh700: 3010 };
const levelValue = (name: string): number => (name in T ? T[name] : Z[name]);

describe("derivePoints: de-accumulation", () => {
  it("GFS: hourly increments up to 120 h, then 3 h intervals spread evenly", () => {
    const hours = [...nativePrecipHours("gfs")];
    // acc(h) = cell*100 + h^2/10 (mm), so the hourly increment at h is (2h-1)/10 and nothing is lost in buckets
    const run = memRun("gfs", { precip_acc: hours, snow_acc: hours }, (name, h, c) => (name === "snow_acc" ? 0 : c * 100 + (h * h) / 10));
    const [p0, p1] = derivePoints(run, "gfs", CELLS);
    expect(p0.precip[1]).toBeCloseTo(0.1, 5);
    expect(p0.precip[7]).toBeCloseTo(1.3, 5);
    expect(p1.precip[7]).toBeCloseTo(1.3, 5); // the cell offset cancels in the increment
    // 3 h bucket sums are exact
    const sums = sumBuckets(p0.precip, [3, 6, 9], 3);
    expect(Array.from(sums)).toEqual([expect.closeTo(0.9, 4), expect.closeTo(3.6 - 0.9, 4), expect.closeTo(8.1 - 3.6, 4)]);
    // 120 -> 123 -> 126: (123^2-120^2)/10 = 72.9 over 3 h = 24.3 mm/h
    expect(p0.precip[121]).toBeCloseTo(24.3, 3);
    expect(p0.precip[123]).toBeCloseTo(24.3, 3);
    expect(p0.precip[124]).toBeCloseTo((126 * 126 - 123 * 123) / 10 / 3, 3);
    expect(p0.precip[0]).toBeNaN();
    expect(p0.snow[5]).toBe(0);
  });

  it("ECMWF: 3 h intervals up to 144 h; a 6 h amount at 144-150 h is split 50/50 over the two 3 h chunk steps", () => {
    const hours = nativePrecipHours("ecmwf");
    const run = memRun("ecmwf", { precip_acc: hours, snow_acc: hours }, (name, h) => (name === "snow_acc" ? 0 : h < 144 ? h : h === 144 ? 144 : 144 + (h - 144) * 2));
    const [p] = derivePoints(run, "ecmwf", CELLS);
    expect(p.precip[1]).toBeCloseTo(1, 5); // 3 mm over (0,3] -> 1 mm/h
    const steps = sumBuckets(p.precip, [141, 144, 147, 150], 3);
    expect(Array.from(steps)).toEqual([3, 3, expect.closeTo(6, 5), expect.closeTo(6, 5)]); // 12 mm in (144,150] -> 6 + 6
    // 6 h buckets after 168 h are exact
    expect(sumBuckets(p.precip, [174], 6)[0]).toBeCloseTo(12, 5);
  });

  it("converts snow from mm water equivalent to cm (x0.7) and keeps precipitation in mm", () => {
    const hours = [3, 6];
    const run = memRun("ecmwf", { precip_acc: hours, snow_acc: hours }, (name, h) => (name === "snow_acc" ? h * 1.0 : h * 2.0));
    const [p] = derivePoints(run, "ecmwf", CELLS);
    expect(sumBuckets(p.snow, [3], 3)[0]).toBeCloseTo(2.1, 5);
    expect(sumBuckets(p.precip, [3], 3)[0]).toBeCloseTo(6, 5);
  });

  it("clamps a tiny negative increment to 0 and throws on a larger one", () => {
    const small = memRun("ecmwf", { precip_acc: [3, 6], snow_acc: [3, 6] }, (name, h) => (name === "precip_acc" && h === 6 ? 9.97 : 10));
    const [p] = derivePoints(small, "ecmwf", [0]);
    expect(p.precip[4]).toBe(0);
    const big = memRun("ecmwf", { precip_acc: [3, 6], snow_acc: [3, 6] }, (name, h) => (name === "precip_acc" && h === 6 ? 9 : 10));
    expect(() => derivePoints(big, "ecmwf", [0])).toThrow(/decreases by 1\.000 mm at hour 6/);
  });

  it("keeps NaN (missing) values as NaN so the validation can see them", () => {
    const run = memRun("ecmwf", { precip_acc: [3], snow_acc: [3] }, (name, h, c) => (c === 1 ? NaN : h));
    const pts = derivePoints(run, "ecmwf", [0, 1]);
    expect(pts[0].precip[2]).toBeCloseTo(1, 5);
    expect(pts[1].precip[2]).toBeNaN();
  });
});

describe("derivePoints: freezing level", () => {
  it("uses freezingLevel() on the pressure levels (same profile as the Open-Meteo path test: 1115 m)", () => {
    const run = memRun("gfs", { precip_acc: [3, 6], snow_acc: [3, 6], ...LEVELS }, (name, h) => (name.startsWith("t") || name.startsWith("gh") ? levelValue(name) : h));
    const [p] = derivePoints(run, "gfs", CELLS);
    expect(p.frzlvl[3]).toBeCloseTo(1115, 5);
    expect(p.frzlvl[6]).toBeCloseTo(1115, 5);
    expect(p.frzlvl[4]).toBeNaN(); // GFS needs no interpolation: only the chunk end hours
  });

  it("interpolates ECMWF's 147/153/159/165 h linearly in time", () => {
    const h = { precip_acc: [144, 150], snow_acc: [144, 150], t1000: [144, 150], t925: [144, 150], t850: [144, 150], t700: [144, 150], gh1000: [144, 150], gh925: [144, 150], gh850: [144, 150], gh700: [144, 150] };
    // warm at 144 h, 0 degC level 400 m higher at 150 h: shift all temperatures by -1 K
    const run = memRun("ecmwf", h, (name, hour) => (name.startsWith("t") && !name.startsWith("tp") ? T[name] - (hour === 150 ? 1 : 0) : name.startsWith("gh") ? Z[name] : hour));
    const [p] = derivePoints(run, "ecmwf", [0]);
    expect(p.frzlvl[147]).toBeCloseTo((p.frzlvl[144] + p.frzlvl[150]) / 2, 5);
    expect(p.frzlvl[150]).toBeLessThan(p.frzlvl[144]);
    expect(p.frzlvl[146]).toBeNaN();
  });
});

describe("validateRun (fail closed)", () => {
  const full = (model: "ecmwf" | "gfs", drop: Partial<Record<string, number[]>> = {}, units: Record<string, string> = {}): GribRun => {
    const h: Record<string, number[]> = { precip_acc: nativePrecipHours(model), snow_acc: nativePrecipHours(model) };
    for (const l of [1000, 925, 850, 700]) {
      h[`t${l}`] = requiredLevelHours(model);
      h[`gh${l}`] = requiredLevelHours(model);
    }
    for (const [k, v] of Object.entries(drop)) h[k] = v!;
    return memRun(model, h, () => 1, units);
  };

  it("accepts a complete run of either model", () => {
    expect(() => validateRun(full("gfs"), "gfs")).not.toThrow();
    expect(() => validateRun(full("ecmwf"), "ecmwf")).not.toThrow();
  });

  it("rejects a missing native hour, a missing variable, a wrong unit and the wrong model", () => {
    expect(() => validateRun(full("gfs", { precip_acc: nativePrecipHours("gfs").filter((h) => h !== 123) }), "gfs")).toThrow(/precip_acc: 1 required hours missing \(e\.g\. 123\)/);
    expect(() => validateRun(full("ecmwf", { t850: requiredLevelHours("ecmwf").filter((h) => h !== 147) }), "ecmwf")).not.toThrow(); // 147 is not a native ECMWF hour
    expect(() => validateRun(full("ecmwf", { t850: requiredLevelHours("ecmwf").filter((h) => h !== 150) }), "ecmwf")).toThrow(/t850/);
    const noGh = full("gfs");
    delete noGh.meta.vars.gh700;
    expect(() => validateRun(noGh, "gfs")).toThrow(/no variable gh700/);
    expect(() => validateRun(full("gfs", {}, { precip_acc: "m" }), "gfs")).toThrow(/precip_acc: unit m, expected mm/);
    expect(() => validateRun(full("gfs"), "ecmwf")).toThrow(/model gfs, expected ecmwf/);
  });
});

describe("chunkCells", () => {
  const grid = makeGrid(0.25);
  const g = { lat0: grid.lat0, lon0: grid.lon0, dlat: grid.dlat, dlon: grid.dlon, ny: grid.ny, nx: grid.nx };

  it("is the identity for the 0.25 degree chunk", () => {
    const c = chunkCells(g, CHUNKS[0]);
    expect(c).toHaveLength(39 * 31);
    expect(c.every((v, i) => v === i)).toBe(true);
  });

  it("takes every second row and column for the 0.5 degree chunk", () => {
    const c = chunkCells(g, CHUNKS[1]);
    expect(c).toHaveLength(20 * 16);
    expect(c.slice(0, 4)).toEqual([0, 2, 4, 6]);
    expect(c[16]).toBe(2 * 31); // second output row = source row 2
    expect(c[c.length - 1]).toBe(38 * 31 + 30);
  });

  it("rejects any other grid", () => {
    expect(() => chunkCells({ ...g, lon0: 32.0 }, CHUNKS[0])).toThrow(/lon0=32/);
    expect(() => chunkCells({ ...g, nx: 61 }, CHUNKS[0])).toThrow(/nx=61/);
  });
});

describe("gribPointSource with a written fixture", () => {
  const RUN = new Date("2026-12-07T00:00:00Z");
  const model = getModel("ecmwf", {});

  it("reads meta.json / fields.f32 and produces the grid's cells", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grib-src-"));
    await writeGribFixture(dir, { model: "ecmwf", run: RUN, availableAt: new Date("2026-12-07T07:55:00Z") });
    const src = gribPointSource(dir);
    expect(src.kind).toBe("grib");
    expect(src.label(model)).toBe("ECMWF IFS 0.25°");
    const meta = await src.runMeta(model);
    expect(meta?.init.toISOString()).toBe("2026-12-07T00:00:00.000Z");
    expect(meta?.availableAt.toISOString()).toBe("2026-12-07T07:55:00.000Z");
    const pts = await src.chunkPoints(model, RUN, CHUNKS[0], { dryRun: true, out: "x", models: ["ecmwf"], force: false, source: "grib" });
    expect(pts).toHaveLength(1209);
    const pts2 = await src.chunkPoints(model, RUN, CHUNKS[1], { dryRun: true, out: "x", models: ["ecmwf"], force: false, source: "grib" });
    expect(pts2).toHaveLength(320);
    const limited = await src.chunkPoints(model, RUN, CHUNKS[0], { dryRun: true, out: "x", models: ["ecmwf"], force: false, source: "grib", maxPoints: 5 });
    expect(limited).toHaveLength(5);
  });

  it("returns null (nothing to do) when the model has no run, and the newest run when there are several", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grib-src-"));
    const src = gribPointSource(dir);
    expect(await src.runMeta(getModel("gfs", {}))).toBeNull();
    await writeGribFixture(dir, { model: "gfs", run: new Date("2026-12-06T12:00:00Z") });
    await writeGribFixture(dir, { model: "gfs", run: RUN });
    expect((await gribPointSource(dir).runMeta(getModel("gfs", {})))?.init.toISOString()).toBe("2026-12-07T00:00:00.000Z");
  });

  it("refuses an incomplete run: the missing hour is an error, not a silent gap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grib-src-"));
    await writeGribFixture(dir, { model: "gfs", run: RUN, dropPrecipHours: [123] });
    await expect(gribPointSource(dir).runMeta(getModel("gfs", {}))).rejects.toThrow(/precip_acc: 1 required hours missing/);
  });

  it("loadGribRun rejects an unknown format and out-of-range offsets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grib-src-"));
    const out = await writeGribFixture(dir, { model: "ecmwf", run: RUN });
    const run = await loadGribRun(out);
    expect(() => run.field("precip_acc", 5)).toThrow(/no field precip_acc at hour 5/);
    run.meta.offsets["precip_acc/3"] = 1e12;
    expect(() => run.field("precip_acc", 3)).toThrow(/outside fields\.f32/);
  });
});
