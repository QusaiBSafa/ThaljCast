/**
 * GEM and ICON on the TS side, with SYNTHETIC fixtures (scripts/ingest/gribFixture.ts): per-model hours and chunks,
 * the "no native snowfall" capability (rain only), attribution per model, and failure isolation of optional models.
 */
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isManifest, type Manifest } from "../../src/lib/manifest";
import { parseTcf } from "../../src/lib/tcf";
import { buildChunk, chunksFor, CHUNKS } from "./build";
import { parseArgs } from "./cli";
import { gridPoints } from "./grid";
import { derivePoints, gribPointSource, nativePrecipHours, requiredLevelHours, runLayers, validateRun, GRIB_LABELS, type GribMeta, type GribRun } from "./gribSource";
import { writeGribFixture } from "./gribFixture";
import { EXIT_OPTIONAL_FAILED, runIngest, type Deps } from "./pipeline";
import { dirStore, type Store } from "./store";
import { chunkGrid } from "./build";
import { sumBuckets } from "./aggregate";

const RUN = new Date("2026-12-07T00:00:00Z");
const NOW = new Date("2026-12-07T12:00:00Z");

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

async function readManifest(out: string): Promise<Manifest> {
  const json = JSON.parse(await readFile(join(out, "manifest/latest.json"), "utf8")) as unknown;
  expect(isManifest(json)).toBe(true);
  return json as Manifest;
}

describe("per-model schedules", () => {
  it("GEM: precipitation every 3 h to 240 h; pressure levels 3 h to 168 h, then 6 h", () => {
    const p = nativePrecipHours("gem");
    expect([p[0], p[p.length - 1], p.length]).toEqual([3, 240, 80]);
    const l = requiredLevelHours("gem");
    expect(l.slice(0, 3)).toEqual([3, 6, 9]);
    expect(l.includes(168) && l.includes(174) && !l.includes(171) && l[l.length - 1] === 240).toBe(true);
  });

  it("ICON: precipitation every 3 h to 180 h; pressure levels 3 h to 168 h, then 174 and 180 h", () => {
    const p = nativePrecipHours("icon");
    expect([p[0], p[p.length - 1], p.length]).toEqual([3, 180, 60]);
    expect(requiredLevelHours("icon").slice(-3)).toEqual([168, 174, 180]);
  });

  it("GFS and ECMWF are unchanged", () => {
    expect(nativePrecipHours("gfs").length).toBe(120 + 80);
    expect(nativePrecipHours("ecmwf").slice(-1)).toEqual([360]);
    expect(requiredLevelHours("gfs").slice(-1)).toEqual([360]);
  });

  it("labels", () => {
    expect(GRIB_LABELS.icon).toBe("DWD ICON 13 km");
    expect(GRIB_LABELS.gem).toBe("GEM 15 km (GDPS)");
  });
});

describe("chunks per model", () => {
  it("GFS and ECMWF keep d01-07 and d08-15", () => {
    expect(chunksFor("gfs")).toBe(CHUNKS);
    expect(chunksFor("ecmwf").map((c) => c.name)).toEqual(["d01-07", "d08-15"]);
  });

  it("GEM: (0,168] every 3 h at 0.25 degrees, then (168,240] every 6 h at 0.5 degrees", () => {
    const [a, b] = chunksFor("gem");
    expect([a.fromHour, a.toHour, a.stepHours, a.gridStep]).toEqual([0, 168, 3, 0.25]);
    expect([b.name, b.fromHour, b.toHour, b.stepHours, b.gridStep]).toEqual(["d08-10", 168, 240, 6, 0.5]);
  });

  it("ICON: second chunk covers (168,180]", () => {
    const [, b] = chunksFor("icon");
    expect([b.name, b.fromHour, b.toHour, b.stepHours]).toEqual(["d08", 168, 180, 6]);
  });
});

describe("layers capability (no native snowfall: rain only)", () => {
  const run = (layers: string[] | undefined, withSnow: boolean): GribRun => {
    const hours = nativePrecipHours("gem");
    const vars: GribMeta["vars"] = { precip_acc: { unit: "mm", hours } };
    if (withSnow) vars.snow_acc = { unit: "mm", hours };
    for (const l of [1000, 925, 850, 700]) {
      vars[`t${l}`] = { unit: "C", hours: requiredLevelHours("gem") };
      vars[`gh${l}`] = { unit: "m", hours: requiredLevelHours("gem") };
    }
    return {
      meta: { format: 1, model: "gem", run: "2026-12-07T00:00Z", availableAt: "2026-12-07T06:00Z", layers, grid: { lat0: 37, lon0: 32.5, dlat: -0.25, dlon: 0.25, ny: 2, nx: 3 }, vars, offsets: {} },
      field: () => new Float32Array(6).fill(1),
    };
  };

  it("runLayers: absent means both; anything else must be a valid list that includes rain", () => {
    expect(runLayers({})).toEqual(["snow", "rain"]);
    expect(runLayers({ layers: ["rain"] })).toEqual(["rain"]);
    expect(() => runLayers({ layers: [] })).toThrow(/layers/);
    expect(() => runLayers({ layers: ["snow"] })).toThrow(/includes "rain"/);
    expect(() => runLayers({ layers: ["hail"] })).toThrow(/layers/);
  });

  it("validateRun: a rain-only run needs no snow_acc, and a run claiming snow without it is rejected", () => {
    expect(() => validateRun(run(["rain"], false), "gem")).not.toThrow();
    expect(() => validateRun(run(["snow", "rain"], false), "gem")).toThrow(/snow_acc/);
    expect(() => validateRun(run(undefined, false), "gem")).toThrow(/snow_acc/);
    expect(() => validateRun(run(["rain"], true), "gem")).toThrow(/layers \["rain"\] but has snow_acc/);
  });

  it("derivePoints gives a rain-only run no snow values at all (never an estimate)", () => {
    const [p] = derivePoints(run(["rain"], false), "gem", [0]);
    expect(p.snow.every((v) => Number.isNaN(v))).toBe(true);
    expect(Number.isFinite(p.precip[3])).toBe(true);
  });

  it("buildChunk without the snow layer writes no snow variable and still counts rain", () => {
    const def = chunksFor("gem")[0];
    const make = (v: number) => Float32Array.from({ length: 361 }, (_, h) => (h === 0 ? NaN : v));
    const points = gridPoints(chunkGrid(def)).map(() => ({ precip: make(0.5), snow: make(NaN), frzlvl: make(1000) }));
    const built = buildChunk(def, RUN, points, ["rain"]);
    const tcf = parseTcf(gunzipSync(built.gz));
    expect(tcf.header.vars.map((v) => v.name)).toEqual(["precip", "frzlvl"]);
    expect(built.maxSnowCm).toBe(0);
    expect(built.maxRainMm).toBeCloseTo(1.5, 5);
    expect(sumBuckets(points[0].precip, [3], 3)[0]).toBeCloseTo(1.5, 5);
  });
});

describe("runIngest with four synthetic models", () => {
  async function setup(opts: { dropIcon?: number[]; dropGfs?: number[] } = {}) {
    const gribDir = await mkdtemp(join(tmpdir(), "grib4-in-"));
    const out = await mkdtemp(join(tmpdir(), "grib4-out-"));
    await writeGribFixture(gribDir, { model: "ecmwf", run: RUN, availableAt: new Date("2026-12-07T07:50:00Z") });
    await writeGribFixture(gribDir, { model: "gfs", run: RUN, availableAt: new Date("2026-12-07T04:30:00Z"), dropPrecipHours: opts.dropGfs });
    await writeGribFixture(gribDir, { model: "icon", run: RUN, availableAt: new Date("2026-12-07T04:00:00Z"), dropPrecipHours: opts.dropIcon });
    await writeGribFixture(gribDir, { model: "gem", run: RUN, availableAt: new Date("2026-12-07T05:30:00Z"), layers: ["rain"] });
    const args = parseArgs(["--dry-run", "--source", "grib", "--grib-dir", gribDir, "--out", out]);
    const deps: Deps = { source: gribPointSource(gribDir), store: dirStore(out), now: () => NOW, fetch };
    return { gribDir, out, args, deps };
  }

  it("publishes all four, with a rain-only GEM and per-model attribution", async () => {
    const { out, args, deps } = await setup();
    expect(args.models).toEqual(["ecmwf", "gfs", "icon", "gem"]);
    expect(await runIngest(args, {}, deps)).toBe(0);
    const m = await readManifest(out);
    expect(Object.keys(m.models).sort()).toEqual(["ecmwf", "gem", "gfs", "icon"]);
    expect(m.attribution).toEqual(["ecmwf", "noaa", "dwd", "eccc"]);
    // capability: written only where a layer is missing
    expect(m.models.gem!.layers).toEqual(["rain"]);
    expect("layers" in m.models.ecmwf!).toBe(false);
    expect("layers" in m.models.gfs!).toBe(false);
    expect("layers" in m.models.icon!).toBe(false);
    expect([m.models.gem!.label, m.models.icon!.label]).toEqual(["GEM 15 km (GDPS)", "DWD ICON 13 km"]);
    expect(m.models.gem!.chunks.map((c) => [c.url, c.fromHour, c.toHour, c.stepHours, c.grid])).toEqual([
      ["runs/gem/2026120700/d01-07.tcf.gz", 0, 168, 3, 0.25],
      ["runs/gem/2026120700/d08-10.tcf.gz", 168, 240, 6, 0.5],
    ]);
    expect(m.models.icon!.chunks.map((c) => [c.fromHour, c.toHour, c.stepHours])).toEqual([[0, 168, 3], [168, 180, 6]]);

    const gem = parseTcf(gunzipSync(await readFile(join(out, m.models.gem!.chunks[0].url))));
    expect(gem.header.vars.map((v) => v.name)).toEqual(["precip", "frzlvl"]);
    expect(gem.times).toHaveLength(56);
    const gem2 = parseTcf(gunzipSync(await readFile(join(out, m.models.gem!.chunks[1].url))));
    expect(gem2.times).toHaveLength(12);
    expect(gem2.times[11]).toBe("2026-12-17T00:00Z");
    const icon = parseTcf(gunzipSync(await readFile(join(out, m.models.icon!.chunks[0].url))));
    expect(icon.header.vars.map((v) => v.name)).toEqual(["precip", "snow", "frzlvl"]);
    const icon2 = parseTcf(gunzipSync(await readFile(join(out, m.models.icon!.chunks[1].url))));
    expect(icon2.times).toEqual(["2026-12-14T06:00Z", "2026-12-14T12:00Z"]);
    expect(m.models.gem!.summary!.maxSnowCm).toBe(0);
    expect(m.models.gem!.summary!.maxRainMm).toBeGreaterThan(0);
  }, 120_000);

  it("a failing optional model (incomplete ICON run) still publishes the other three and exits 3", async () => {
    const { out, args, deps } = await setup({ dropIcon: [150] });
    expect(await runIngest(args, {}, deps)).toBe(EXIT_OPTIONAL_FAILED);
    expect(EXIT_OPTIONAL_FAILED).toBe(3);
    const m = await readManifest(out);
    expect(Object.keys(m.models).sort()).toEqual(["ecmwf", "gem", "gfs"]);
    expect(m.attribution).toEqual(["ecmwf", "noaa", "eccc"]);
  }, 120_000);

  it("a failing required model still exits 1 (as before), and the others are still published", async () => {
    const { out, args, deps } = await setup({ dropGfs: [123] });
    expect(await runIngest(args, {}, deps)).toBe(1);
    expect(Object.keys((await readManifest(out)).models).sort()).toEqual(["ecmwf", "gem", "icon"]);
  }, 120_000);

  it("both a required and an optional failure: exit 1", async () => {
    const { args, deps } = await setup({ dropGfs: [123], dropIcon: [150] });
    expect(await runIngest(args, {}, deps)).toBe(1);
  }, 120_000);

  it("never writes when an optional model fails before publishing (store untouched for that model)", async () => {
    const gribDir = await mkdtemp(join(tmpdir(), "grib4-in-"));
    await writeGribFixture(gribDir, { model: "icon", run: RUN, dropPrecipHours: [150] });
    const store: Store = {
      readManifest: vi.fn(async () => null),
      putRunFile: vi.fn(async () => "u"),
      putManifest: vi.fn(async () => {}),
      deleteUrls: vi.fn(async () => {}),
    };
    const args = parseArgs(["--dry-run", "--source", "grib", "--grib-dir", gribDir, "--model", "icon"]);
    expect(await runIngest(args, {}, { source: gribPointSource(gribDir), store, now: () => NOW, fetch })).toBe(3);
    expect(store.putRunFile).not.toHaveBeenCalled();
    expect(store.putManifest).not.toHaveBeenCalled();
  }, 60_000);

  it("--model icon / gem need the grib source; Open-Meteo stays ecmwf + gfs", () => {
    expect(parseArgs([]).models).toEqual(["ecmwf", "gfs"]);
    expect(() => parseArgs(["--model", "gem"])).toThrow(/only available from the GRIB source/);
    expect(parseArgs(["--source", "grib", "--grib-dir", "x", "--model", "gem", "--model", "icon"]).models).toEqual(["gem", "icon"]);
  });
});

describe("existing manifests keep working", () => {
  it("a two-model GRIB run is byte-for-byte what it was: no layers key, attribution ecmwf + noaa", async () => {
    const gribDir = await mkdtemp(join(tmpdir(), "grib2-in-"));
    const out = await mkdtemp(join(tmpdir(), "grib2-out-"));
    await writeGribFixture(gribDir, { model: "ecmwf", run: RUN });
    await writeGribFixture(gribDir, { model: "gfs", run: RUN });
    const args = parseArgs(["--dry-run", "--source", "grib", "--grib-dir", gribDir, "--out", out]);
    expect(await runIngest(args, {}, { source: gribPointSource(gribDir), store: dirStore(out), now: () => NOW, fetch })).toBe(0);
    const m = await readManifest(out);
    expect(m.attribution).toEqual(["ecmwf", "noaa"]);
    expect(JSON.stringify(m)).not.toContain("layers");
  }, 120_000);
});
