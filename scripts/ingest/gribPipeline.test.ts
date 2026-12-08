import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isManifest, type Manifest } from "../../src/lib/manifest";
import { parseTcf } from "../../src/lib/tcf";
import { assertGribIsolation, parseArgs } from "./cli";
import { FIXTURE_SNOW_FRACTION, fixturePrecipAcc, wetness, writeGribFixture } from "./gribFixture";
import { gribPointSource } from "./gribSource";
import { runIngest, type Deps, type PointSource } from "./pipeline";
import { dirStore, type Store } from "./store";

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

describe("parseArgs: --source / --grib-dir", () => {
  it("defaults to Open-Meteo and parses grib", () => {
    expect(parseArgs([]).source).toBe("openmeteo");
    const a = parseArgs(["--dry-run", "--source", "grib", "--grib-dir", "/tmp/g"]);
    expect(a.source).toBe("grib");
    expect(a.gribDir).toBe("/tmp/g");
  });

  it("rejects inconsistent combinations", () => {
    expect(() => parseArgs(["--source", "grib"])).toThrow(/needs --grib-dir/);
    expect(() => parseArgs(["--grib-dir", "x"])).toThrow(/only makes sense with --source grib/);
    expect(() => parseArgs(["--source", "icon"])).toThrow(/unknown source/);
    expect(() => parseArgs(["--dry-run", "--source", "grib", "--grib-dir", "x", "--fixture", "f"])).toThrow(/--fixture/);
  });
});

describe("assertGribIsolation (plan 7.3 row 2)", () => {
  const grib = { source: "grib", dryRun: false } as const;

  it("refuses a real GRIB run without BLOB_PREFIX", () => {
    expect(() => assertGribIsolation(grib, {})).toThrow(/non-empty BLOB_PREFIX/);
    expect(() => assertGribIsolation(grib, { BLOB_PREFIX: "" })).toThrow(/non-empty BLOB_PREFIX/);
    expect(() => assertGribIsolation(grib, { BLOB_PREFIX: "  " })).toThrow(/non-empty BLOB_PREFIX/);
  });

  it("allows it with a prefix, in a dry run (local files only), and never touches the Open-Meteo source", () => {
    expect(() => assertGribIsolation(grib, { BLOB_PREFIX: "preview/grib/" })).not.toThrow();
    expect(() => assertGribIsolation({ source: "grib", dryRun: true }, {})).not.toThrow();
    expect(() => assertGribIsolation({ source: "openmeteo", dryRun: false }, {})).not.toThrow();
  });

  it("runIngest enforces it before anything is read or written", async () => {
    const store: Store = {
      readManifest: vi.fn(async () => null),
      putRunFile: vi.fn(async () => "u"),
      putManifest: vi.fn(async () => {}),
      deleteUrls: vi.fn(async () => {}),
    };
    const args = { ...parseArgs(["--dry-run", "--source", "grib", "--grib-dir", "x"]), dryRun: false };
    const deps: Deps = { source: gribPointSource("x"), store, now: () => NOW, fetch };
    await expect(runIngest(args, {}, deps)).rejects.toThrow(/BLOB_PREFIX/);
    expect(store.readManifest).not.toHaveBeenCalled();
    expect(store.putManifest).not.toHaveBeenCalled();
  });
});

describe("runIngest --source grib (dry-run, synthetic fixture)", () => {
  it("writes TCF chunks and a manifest with source grib, then skips the same run", async () => {
    const gribDir = await mkdtemp(join(tmpdir(), "grib-in-"));
    const out = await mkdtemp(join(tmpdir(), "grib-out-"));
    await writeGribFixture(gribDir, { model: "ecmwf", run: RUN, availableAt: new Date("2026-12-07T07:50:00Z") });
    await writeGribFixture(gribDir, { model: "gfs", run: RUN, availableAt: new Date("2026-12-07T04:30:00Z") });
    const args = parseArgs(["--dry-run", "--source", "grib", "--grib-dir", gribDir, "--out", out]);
    const deps: Deps = { source: gribPointSource(gribDir), store: dirStore(out), now: () => NOW, fetch };

    expect(await runIngest(args, {}, deps)).toBe(0);

    const manifest = await readManifest(out);
    expect(manifest.attribution).toEqual(["ecmwf", "noaa"]);
    expect(Object.keys(manifest.models).sort()).toEqual(["ecmwf", "gfs"]);
    const e = manifest.models.ecmwf!;
    expect([e.source, e.label, e.run, e.availableAt]).toEqual(["grib", "ECMWF IFS 0.25°", "2026-12-07T00:00Z", "2026-12-07T07:50Z"]);
    expect(manifest.models.gfs!.label).toBe("GFS 0.25°");
    expect(e.chunks.map((c) => [c.url, c.fromHour, c.toHour, c.stepHours, c.grid])).toEqual([
      ["runs/ecmwf/2026120700/d01-07.tcf.gz", 0, 168, 3, 0.25],
      ["runs/ecmwf/2026120700/d08-15.tcf.gz", 168, 360, 6, 0.5],
    ]);

    // values: the fixture's first 3 h step at cell (0,0) is acc(3h) with ECMWF's 3-hourly natives (exact)
    const tcf = parseTcf(gunzipSync(await readFile(join(out, e.chunks[0].url))));
    expect(tcf.times).toHaveLength(56);
    const wet = wetness(0, 0, 39, 31);
    expect(tcf.get("precip", 0)[0]).toBeCloseTo(fixturePrecipAcc(3, wet), 1);
    expect(tcf.get("snow", 0)[0]).toBeCloseTo(0.7 * FIXTURE_SNOW_FRACTION * fixturePrecipAcc(3, wet), 1);
    // 6 h step at 150-168: 50/50 split of the ECMWF 6 h amount over (144,147] and (147,150]
    const a = tcf.get("precip", 48)[0]; // valid 147 h
    const b = tcf.get("precip", 49)[0]; // valid 150 h
    expect(a).toBeCloseTo(b, 1);
    expect(a).toBeCloseTo((fixturePrecipAcc(150, wet) - fixturePrecipAcc(144, wet)) / 2, 1);
    expect(tcf.get("frzlvl", 0)[0]).toBeGreaterThan(500);
    const tcf2 = parseTcf(gunzipSync(await readFile(join(out, e.chunks[1].url))));
    expect(tcf2.times).toHaveLength(32);
    expect(e.summary!.maxSnowCm).toBeGreaterThan(0);

    // Same run again: nothing to do, manifest untouched
    expect(await runIngest(args, {}, deps)).toBe(0);
    expect((await readManifest(out)).generatedAt).toBe(manifest.generatedAt);
  }, 60_000);

  it("a model with no GRIB run is 'nothing to do' (exit 0), not a failure", async () => {
    const gribDir = await mkdtemp(join(tmpdir(), "grib-in-"));
    const out = await mkdtemp(join(tmpdir(), "grib-out-"));
    await writeGribFixture(gribDir, { model: "gfs", run: RUN });
    const args = parseArgs(["--dry-run", "--source", "grib", "--grib-dir", gribDir, "--out", out]);
    expect(await runIngest(args, {}, { source: gribPointSource(gribDir), store: dirStore(out), now: () => NOW, fetch })).toBe(0);
    expect(Object.keys((await readManifest(out)).models)).toEqual(["gfs"]);
  }, 60_000);

  it("an incomplete run fails (exit 1) and publishes nothing", async () => {
    const gribDir = await mkdtemp(join(tmpdir(), "grib-in-"));
    await writeGribFixture(gribDir, { model: "gfs", run: RUN, dropPrecipHours: [123] });
    const store: Store = {
      readManifest: vi.fn(async () => null),
      putRunFile: vi.fn(async () => "u"),
      putManifest: vi.fn(async () => {}),
      deleteUrls: vi.fn(async () => {}),
    };
    const args = parseArgs(["--dry-run", "--source", "grib", "--grib-dir", gribDir, "--model", "gfs"]);
    expect(await runIngest(args, {}, { source: gribPointSource(gribDir), store, now: () => NOW, fetch })).toBe(1);
    expect(store.putRunFile).not.toHaveBeenCalled();
    expect(store.putManifest).not.toHaveBeenCalled();
  }, 60_000);
});

describe("the empty-run fallback is Open-Meteo only", () => {
  const stub = (kind: "open-meteo" | "grib") => {
    const chunkPoints = vi.fn(async () => {
      throw new Error("precip: only 0.0% of cells are finite");
    });
    const source: PointSource = {
      kind,
      label: (m) => m.label,
      runMeta: async () => ({ init: RUN, availableAt: new Date("2026-12-07T08:00:00Z") }),
      chunkPoints,
    };
    return { source, chunkPoints };
  };
  const store: Store = { readManifest: async () => null, putRunFile: async () => "u", putManifest: async () => {}, deleteUrls: async () => {} };
  const args = parseArgs(["--dry-run", "--model", "gfs"]);

  it("Open-Meteo retries once with the run 12 h earlier", async () => {
    const { source, chunkPoints } = stub("open-meteo");
    expect(await runIngest(args, {}, { source, store, now: () => NOW, fetch })).toBe(1);
    expect(chunkPoints).toHaveBeenCalledTimes(2);
  });

  it("GRIB does not: an incomplete run is a real failure", async () => {
    const { source, chunkPoints } = stub("grib");
    expect(await runIngest({ ...args, source: "grib", gribDir: "x" }, {}, { source, store, now: () => NOW, fetch })).toBe(1);
    expect(chunkPoints).toHaveBeenCalledTimes(1);
  });
});
