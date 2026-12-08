import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeTcf } from "../../src/lib/tcf";
import { gzipSync } from "node:zlib";
import {
  allPlaces, compareRuns, diffStats, FIXED_PLACES, loadRun, loadSide, overlap, parseCompareArgs, pearson, percentile, runCompare,
} from "./compare";
import { parseArgs } from "./cli";
import { writeGribFixture } from "./gribFixture";
import { gribPointSource } from "./gribSource";
import { runIngest } from "./pipeline";
import { dirStore } from "./store";

// All data here is SYNTHETIC: gribFixture.ts writes made-up GRIB-run files, the real ingest pipeline turns them
// into TCF chunks and a manifest in a directory, and compare.ts reads those directories back.

const RUN = new Date("2026-12-07T00:00:00Z");
const NOW = new Date("2026-12-07T12:00:00Z");

async function publish(precipScale: number, run = RUN, models: ("ecmwf" | "gfs")[] = ["ecmwf", "gfs"]): Promise<string> {
  const gribDir = await mkdtemp(join(tmpdir(), "cmp-grib-"));
  const out = await mkdtemp(join(tmpdir(), "cmp-out-"));
  for (const model of models) await writeGribFixture(gribDir, { model, run, precipScale });
  const args = parseArgs(["--dry-run", "--source", "grib", "--grib-dir", gribDir, "--out", out]);
  expect(await runIngest(args, {}, { source: gribPointSource(gribDir), store: dirStore(out), now: () => NOW, fetch })).toBe(0);
  return out;
}

let same1: string;
let same2: string;
let wetter: string;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  [same1, same2, wetter] = await Promise.all([publish(1), publish(1), publish(1.1)]);
}, 120_000);

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("statistics", () => {
  it("diffStats: bias, MAE, max, p99 and the share within tolerance", () => {
    const a = [Float32Array.from([0, 1, 2, NaN]), Float32Array.from([3, 4, NaN, 6])];
    const b = [Float32Array.from([0, 2, 2, 5]), Float32Array.from([3, 4, 7, 8])];
    const s = diffStats(a, b, 0.5);
    expect(s.n).toBe(6); // finite on both sides: diffs 0, 1, 0, 0, 0, 2
    expect([s.onlyA, s.onlyB]).toEqual([0, 2]);
    expect(s.bias).toBeCloseTo(0.5, 6);
    expect(s.mae).toBeCloseTo(0.5, 6);
    expect(s.maxAbs).toBe(2);
    expect(s.p99Abs).toBe(2);
    expect(s.withinTol).toBeCloseTo(4 / 6, 6);
  });

  it("percentile, overlap and pearson", () => {
    expect(percentile(Float64Array.from([1, 2, 3, 4]), 0.5)).toBe(2);
    expect(overlap([true, true, false], [true, false, false])).toEqual({ iou: 0.5, a: 2, b: 1 });
    expect(overlap([false], [false]).iou).toBeNaN();
    const x = [Float32Array.from([1, 2, 3, 4])];
    expect(pearson(x, [Float32Array.from([2, 4, 6, 8])], 0).r).toBeCloseTo(1, 9);
    expect(pearson(x, [Float32Array.from([4, 3, 2, 1])], 0).r).toBeCloseTo(-1, 9);
  });
});

describe("places", () => {
  it("covers the plan's validation points and every town page without duplicates", () => {
    const names = FIXED_PLACES.map((p) => p.name);
    for (const n of ["Hebron", "Jerusalem", "Amman", "Beirut", "Damascus", "Mount Hermon"]) expect(names).toContain(n);
    const all = allPlaces();
    expect(all.length).toBeGreaterThanOrEqual(FIXED_PLACES.length);
    const keys = all.map((p) => `${p.lat},${p.lon}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("runCompare on directories written by the pipeline", () => {
  it("identical runs: no differences anywhere, every acceptance rule passes", async () => {
    const { markdown, json, code } = await runCompare({ a: same1, b: same2, models: ["ecmwf", "gfs"] });
    expect(code).toBe(0);
    expect(markdown).toContain("## ECMWF");
    expect(markdown).toContain("## GFS");
    expect(markdown).toContain("Headers identical");
    expect(markdown).toMatch(/\| Hebron \| 31\.53 \| 35\.1 \|/);
    for (const place of ["Jerusalem", "Amman", "Beirut", "Damascus", "Mount Hermon"]) expect(markdown).toContain(`| ${place} |`);
    expect(markdown).not.toMatch(/\| FAIL \|/);
    expect(markdown).toMatch(/\| PASS \|/);
    const ecmwf = (json as { model: string; cellStats: { variable: string; stats: { maxAbs: number; n: number } }[] }[])[0];
    expect(ecmwf.model).toBe("ecmwf");
    expect(ecmwf.cellStats.every((r) => r.stats.maxAbs === 0 && r.stats.n > 0)).toBe(true);
  });

  it("a 10% wetter B shows up as +10% in the totals, a bias in the cells and a FAIL against the ECMWF 2% rule", async () => {
    const { markdown, code } = await runCompare({ a: same1, b: wetter, models: ["ecmwf"] });
    expect(code).toBe(0); // acceptance results do not change the exit code
    expect(markdown).toMatch(/\| \+10\.\d% \|/);
    expect(markdown).toContain("| FAIL |");
    const run1 = await loadRun(await loadSide(same1), "ecmwf");
    const run2 = await loadRun(await loadSide(wetter), "ecmwf");
    const c = compareRuns(run1, run2);
    const precip = c.cellStats.find((r) => r.variable === "precip" && r.chunk === "0-168 h")!;
    expect(precip.stats.bias).toBeGreaterThan(0);
    // per-step sums are noisy at the 0.1 mm quantisation, the sum over the whole chunk is not
    const first = c.steps.slice(0, 56);
    const total = (k: "precipA" | "precipB") => first.reduce((acc, s) => acc + s[k], 0);
    expect(total("precipA")).toBeGreaterThan(100);
    expect(total("precipB") / total("precipA")).toBeCloseTo(1.1, 1); // within 0.05: TCF stores 0.1 mm steps
  });

  it("different runs make the headers differ: exit code 1, no cell comparison", async () => {
    const older = await publish(1, new Date("2026-12-06T12:00:00Z"), ["ecmwf"]);
    const { markdown, code } = await runCompare({ a: same1, b: older, models: ["ecmwf"] });
    expect(code).toBe(1);
    expect(markdown).toContain("Headers differ");
    expect(markdown).toMatch(/run differs: A 2026-12-07T00:00Z, B 2026-12-06T12:00Z/);
    expect(markdown).not.toContain("### Cell-by-cell");
  });

  it("different grids or variables make the headers differ", async () => {
    const a = await loadRun(await loadSide(same1), "ecmwf");
    const b = await loadRun(await loadSide(same2), "ecmwf");
    const g = b.chunks[0].file.header.grid;
    const odd = encodeTcf({
      grid: { ...g, lat0: g.lat0 - 0.25 },
      times: b.chunks[0].file.times,
      vars: [{ spec: { name: "precip", unit: "inch", scale: 0.1, offset: 0, accum: "step" }, data: b.chunks[0].file.times.map(() => new Float32Array(g.ny * g.nx)) }],
    });
    b.chunks[0] = { meta: b.chunks[0].meta, file: (await import("../../src/lib/tcf")).parseTcf(odd) };
    const diffs = compareRuns(a, b).headers.differences.join("\n");
    expect(diffs).toMatch(/grid lat0 differs/);
    expect(diffs).toMatch(/variables differ/);
  });

  it("compares a previous run by YYYYMMDDHH when the manifest lists it", async () => {
    // publish an older run into the same directory so that it becomes a previous run
    const gribDir = await mkdtemp(join(tmpdir(), "cmp-grib-"));
    const out = await mkdtemp(join(tmpdir(), "cmp-out-"));
    const older = new Date("2026-12-06T12:00:00Z");
    for (const r of [older, RUN]) {
      await writeGribFixture(gribDir, { model: "gfs", run: r });
      await runIngest(parseArgs(["--dry-run", "--source", "grib", "--grib-dir", gribDir, "--out", out, "--model", "gfs"]), {}, { source: gribPointSource(gribDir), store: dirStore(out), now: () => NOW, fetch });
    }
    const side = await loadSide(out);
    const prev = await loadRun(side, "gfs", "2026120612");
    expect(prev.run).toBe("2026-12-06T12:00Z");
    await expect(loadRun(side, "gfs", "2026010100")).rejects.toThrow(/neither the current run/);
  }, 60_000);
});

describe("loading", () => {
  it("reads a manifest and its chunks over HTTP (mocked fetch)", async () => {
    const dir = same1;
    const manifest = JSON.parse(await readFile(join(dir, "manifest/latest.json"), "utf8")) as { models: Record<string, { chunks: { url: string }[] }> };
    for (const m of Object.values(manifest.models)) for (const c of m.chunks) c.url = `https://blob.example/${c.url}`;
    const fake = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://blob.example/manifest/latest.json") return new Response(JSON.stringify(manifest));
      if (url.startsWith("https://blob.example/runs/")) return new Response(await readFile(join(dir, url.slice("https://blob.example/".length))));
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch;
    const side = await loadSide("https://blob.example/manifest/latest.json", { fetch: fake });
    const run = await loadRun(side, "gfs");
    expect(run.chunks).toHaveLength(2);
    expect(run.chunks[0].file.times).toHaveLength(56);
    await expect(loadSide("https://blob.example/nope.json", { fetch: fake })).rejects.toThrow(/HTTP 404/);
  });

  it("accepts a latest.json path and rejects things that are not manifests", async () => {
    const side = await loadSide(join(same1, "manifest/latest.json"));
    expect((await loadRun(side, "ecmwf")).chunks).toHaveLength(2);
    const bad = join(await mkdtemp(join(tmpdir(), "cmp-bad-")), "x.json");
    await writeFile(bad, "{}");
    await expect(loadSide(bad)).rejects.toThrow(/not a manifest/);
    await expect(loadSide("/nonexistent/dir")).rejects.toThrow(/no such file/);
  });

  it("a truncated chunk is an error, not a silent partial comparison", async () => {
    const side = await loadSide(same1);
    const real = side.readChunk;
    side.readChunk = async (url) => gzipSync(new Uint8Array((await import("node:zlib")).gunzipSync(await real(url))).subarray(0, 30));
    await expect(loadRun(side, "gfs")).rejects.toThrow();
  });
});

describe("parseCompareArgs", () => {
  it("parses and validates", () => {
    expect(parseCompareArgs(["--a", "x", "--b", "y"])).toEqual({ a: "x", b: "y", models: ["ecmwf", "gfs"], run: undefined, json: undefined });
    expect(parseCompareArgs(["--a", "x", "--b", "y", "--model", "gfs", "--run", "2026120700", "--json", "o.json"])).toMatchObject({ models: ["gfs"], run: "2026120700", json: "o.json" });
    expect(() => parseCompareArgs(["--a", "x"])).toThrow(/--a and --b/);
    expect(() => parseCompareArgs(["--a", "x", "--b", "y", "--model", "icon"])).toThrow(/unknown model/);
    expect(() => parseCompareArgs(["--a", "x", "--b", "y", "--run", "soon"])).toThrow(/YYYYMMDDHH/);
    expect(() => parseCompareArgs(["--zzz"])).toThrow(/unknown argument/);
  });
});
