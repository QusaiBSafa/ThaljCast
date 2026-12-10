import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isManifest, type Manifest } from "../../src/lib/manifest";
import { parseTcf } from "../../src/lib/tcf";
import { CHUNKS, chunkGrid, fetchWindow } from "./build";
import { parseArgs } from "./cli";
import { HttpError } from "./http";
import { gridPoints, splitBatches } from "./grid";
import { fixtureSource, getModel, MAX_BATCH_POINTS, parseBatch, type DataSource } from "./openmeteo";
import { isRunNotReady, runIngest, type Deps } from "./pipeline";
import { dirStore, type Store } from "./store";

const RUN = new Date("2026-12-07T00:00:00Z");
const NOW = new Date("2026-12-07T12:00:00Z");

function hourlyTimes(from: number, to: number): string[] {
  return Array.from({ length: to - from + 1 }, (_, i) =>
    new Date(RUN.getTime() + (from + i) * 3_600_000).toISOString().slice(0, 16),
  );
}

/** A synthetic Open-Meteo multi-location response: 0.5 mm and 0.2 cm every hour, ECMWF without a native freezing level. */
function apiResponse(n: number, from: number, to: number, ecmwf: boolean): unknown {
  const time = hourlyTimes(from, to);
  const fill = (v: number | null) => time.map(() => v);
  const loc = () => {
    const hourly: Record<string, unknown> = {
      time,
      precipitation: fill(0.5),
      snowfall: fill(0.2),
      freezing_level_height: fill(ecmwf ? null : 1200),
    };
    if (ecmwf) {
      for (const [level, t, z] of [[1000, 8, 110], [925, 4, 760], [850, -4, 1470], [700, -12, 3010]]) {
        hourly[`temperature_${level}hPa`] = fill(t);
        hourly[`geopotential_height_${level}hPa`] = fill(z);
      }
    }
    return { hourly };
  };
  return n === 1 ? loc() : Array.from({ length: n }, loc);
}

async function writeFixtures(dir: string, model: "ecmwf" | "gfs", maxPoints?: number): Promise<void> {
  const secs = (d: Date) => d.getTime() / 1000;
  await writeFile(
    join(dir, `${model}-meta.json`),
    JSON.stringify({
      last_run_initialisation_time: secs(RUN),
      last_run_availability_time: secs(new Date("2026-12-07T08:05:00Z")),
    }),
  );
  for (const def of CHUNKS) {
    const points = gridPoints(chunkGrid(def)).slice(0, maxPoints);
    const w = fetchWindow(def);
    for (const [i, batch] of splitBatches(points, MAX_BATCH_POINTS).entries()) {
      await writeFile(join(dir, `${model}-${def.name}-${i}.json`), JSON.stringify(apiResponse(batch.length, w.fromHour, w.toHour, model === "ecmwf")));
    }
  }
}

async function readOut(out: string): Promise<Manifest> {
  const json = JSON.parse(await readFile(join(out, "manifest/latest.json"), "utf8")) as unknown;
  expect(isManifest(json)).toBe(true);
  return json as Manifest;
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("parseBatch", () => {
  const gfs = getModel("gfs", {});

  it("aligns values by timestamp and keeps nulls as NaN", () => {
    const json = { hourly: { time: ["2026-12-07T01:00", "2026-12-07T02:00"], precipitation: [1, null], snowfall: [0, 0], freezing_level_height: [900, 950] } };
    const [p] = parseBatch(json, RUN, gfs, 1);
    expect(p.precip[1]).toBe(1);
    expect(p.precip[2]).toBeNaN();
    expect(p.frzlvl[2]).toBe(950);
    expect(p.precip[3]).toBeNaN();
  });

  it("rejects a response with the wrong number of locations", () => {
    expect(() => parseBatch([{ hourly: { time: [] } }], RUN, gfs, 2)).toThrow(/expected 2/);
  });

  it("derives the freezing level from pressure levels where the model value is null", () => {
    const ecmwf = getModel("ecmwf", {});
    const [p] = parseBatch(apiResponse(1, 1, 3, true), RUN, ecmwf, 1);
    expect(p.frzlvl[1]).toBeCloseTo(1115, 5);
  });
});

describe("parseArgs", () => {
  it("has defaults", () => {
    expect(parseArgs([])).toEqual({ dryRun: false, out: ".ingest-out", models: ["ecmwf", "gfs"], force: false });
  });

  it("parses every flag", () => {
    const a = parseArgs(["--dry-run", "--out", "o", "--model", "gfs", "--force", "--fixture", "f", "--max-points", "5"]);
    expect(a).toEqual({ dryRun: true, out: "o", models: ["gfs"], force: true, fixture: "f", maxPoints: 5 });
  });

  it("rejects unknown flags, bad models and fixtures without --dry-run", () => {
    expect(() => parseArgs(["--nope"])).toThrow();
    expect(() => parseArgs(["--model", "icon"])).toThrow();
    expect(() => parseArgs(["--max-points", "0", "--dry-run"])).toThrow();
    expect(() => parseArgs(["--fixture", "f"])).toThrow(/dry-run/);
  });
});

describe("runIngest with fixtures (dry-run)", () => {
  it("writes TCF chunks and a manifest for GFS, then skips the same run next time", async () => {
    const fixtures = await mkdtemp(join(tmpdir(), "ingest-fx-"));
    const out = await mkdtemp(join(tmpdir(), "ingest-out-"));
    await writeFixtures(fixtures, "gfs");
    const args = parseArgs(["--dry-run", "--fixture", fixtures, "--out", out, "--model", "gfs"]);
    const deps: Deps = { source: fixtureSource(fixtures), store: dirStore(out), now: () => NOW, fetch };

    expect(await runIngest(args, {}, deps)).toBe(0);

    const manifest = await readOut(out);
    const gfs = manifest.models.gfs!;
    expect(gfs.run).toBe("2026-12-07T00:00Z");
    expect(gfs.availableAt).toBe("2026-12-07T08:05Z");
    expect(gfs.chunks.map((c) => [c.url, c.fromHour, c.toHour, c.stepHours, c.grid])).toEqual([
      ["runs/gfs/2026120700/d01-07.tcf.gz", 0, 168, 3, 0.25],
      ["runs/gfs/2026120700/d08-15.tcf.gz", 168, 360, 6, 0.5],
    ]);
    const bytes = await readFile(join(out, gfs.chunks[0].url));
    expect(gfs.chunks[0].bytes).toBe(bytes.length);
    const tcf = parseTcf(gunzipSync(bytes));
    expect(tcf.times).toHaveLength(56);
    expect(tcf.get("precip", 0)[0]).toBeCloseTo(1.5, 5);
    expect(tcf.get("snow", 0)[0]).toBeCloseTo(0.6, 5);
    expect(tcf.get("frzlvl", 0)[0]).toBeCloseTo(1200, -1);
    const tcf2 = parseTcf(gunzipSync(await readFile(join(out, gfs.chunks[1].url))));
    expect(tcf2.times).toHaveLength(32);
    expect(tcf2.get("precip", 0)[0]).toBeCloseTo(3, 5);
    expect(gfs.summary).toEqual({ maxSnowCm: 1.2, maxRainMm: 1.3 }); // 6 h: 3 mm precip minus 1.2 cm / 0.7 of snow water

    // Same run again: nothing to do, files untouched, exit 0.
    expect(await runIngest(args, {}, deps)).toBe(0);
    expect((await readOut(out)).generatedAt).toBe(manifest.generatedAt);
  }, 30_000);

  it("merges a second model into the same manifest and handles --max-points", async () => {
    const fixtures = await mkdtemp(join(tmpdir(), "ingest-fx-"));
    const out = await mkdtemp(join(tmpdir(), "ingest-out-"));
    await writeFixtures(fixtures, "gfs", 12);
    await writeFixtures(fixtures, "ecmwf", 12);
    const deps: Deps = { source: fixtureSource(fixtures), store: dirStore(out), now: () => NOW, fetch };

    await runIngest(parseArgs(["--dry-run", "--fixture", fixtures, "--out", out, "--max-points", "12", "--model", "gfs"]), {}, deps);
    await runIngest(parseArgs(["--dry-run", "--fixture", fixtures, "--out", out, "--max-points", "12", "--model", "ecmwf"]), {}, deps);

    const manifest = await readOut(out);
    expect(Object.keys(manifest.models).sort()).toEqual(["ecmwf", "gfs"]);
    const tcf = parseTcf(gunzipSync(await readFile(join(out, manifest.models.ecmwf!.chunks[0].url))));
    expect(tcf.get("frzlvl", 0)[0]).toBeCloseTo(1120, -1); // derived from pressure levels
    expect(tcf.get("precip", 0)[12]).toBeNaN(); // beyond the 12 fetched points
  }, 30_000);
});

describe("runIngest failure handling", () => {
  it("touches nothing in the store when a fetch fails, and exits 1", async () => {
    const fixtures = await mkdtemp(join(tmpdir(), "ingest-fx-"));
    await writeFixtures(fixtures, "gfs", 12);
    const inner = fixtureSource(fixtures);
    const failing: DataSource = {
      runMeta: inner.runMeta,
      batch: (model, run, chunk, i, w, pts) => (chunk === "d08-15" ? Promise.reject(new Error("HTTP 429")) : inner.batch(model, run, chunk, i, w, pts)),
    };
    const store: Store = {
      readManifest: vi.fn(async () => null),
      putRunFile: vi.fn(async () => "u"),
      putManifest: vi.fn(async () => {}),
      deleteUrls: vi.fn(async () => {}),
    };
    const args = parseArgs(["--dry-run", "--max-points", "12", "--model", "gfs"]);
    const code = await runIngest(args, {}, { source: failing, store, now: () => NOW, fetch });
    expect(code).toBe(1);
    expect(store.putRunFile).not.toHaveBeenCalled();
    expect(store.putManifest).not.toHaveBeenCalled();
  });

  it("revalidates after publishing, warns (exit 0) if that fails, and prunes afterwards", async () => {
    const fixtures = await mkdtemp(join(tmpdir(), "ingest-fx-"));
    await writeFixtures(fixtures, "gfs", 12);
    const order: string[] = [];
    const existing: Manifest = {
      schema: 1,
      generatedAt: "x",
      domain: { lat: [27.5, 37], lon: [32.5, 40] },
      models: {
        gfs: {
          label: "GFS",
          source: "open-meteo",
          run: "2026-12-06T12:00Z",
          availableAt: "2026-12-06T18:00Z",
          chunks: [],
          previousRuns: ["2026-12-06T00:00Z", "2026-12-05T12:00Z", "2026-12-05T00:00Z"],
        },
      },
      attribution: [],
    };
    const store: Store = {
      readManifest: async () => existing,
      putRunFile: async (p) => `https://b.example/${p}`,
      putManifest: async () => void order.push("manifest"),
      deleteUrls: async (urls) => void order.push(`delete ${urls.join(",")}`),
    };
    const failingFetch = vi.fn(async () => {
      order.push("revalidate");
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const args = parseArgs(["--dry-run", "--max-points", "12", "--model", "gfs"]);
    // Revalidation is skipped in dry-run; clear the flag while keeping the fixture source and the fake store.
    const live = { ...args, dryRun: false };
    const code = await runIngest(live, { SITE_URL: "https://site.example", REVALIDATE_SECRET: "s3cret" }, {
      source: fixtureSource(fixtures),
      store,
      now: () => NOW,
      fetch: failingFetch,
    });
    expect(code).toBe(0);
    expect(order).toEqual([
      "manifest",
      "revalidate",
      "delete https://b.example/runs/gfs/2026120500/d01-07.tcf.gz,https://b.example/runs/gfs/2026120500/d08-15.tcf.gz",
    ]);
    const secretLogged = [...(console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls].flat().join(" ");
    expect(secretLogged).not.toContain("s3cret");
  }, 30_000);
});

describe("runIngest when the newest run is not available", () => {
  const NEWEST = new Date("2026-12-07T12:00:00Z");
  const NOT_AVAILABLE = `HTTP 400: {"error":true,"reason":"The requested model run is not available. Model: ncep_gfs013, run: 2026-12-07T12:00Z"}`;

  function manifestWith(run: string): Manifest {
    return {
      schema: 1,
      generatedAt: "x",
      domain: { lat: [27.5, 37], lon: [32.5, 40] },
      models: { gfs: { label: "GFS", source: "open-meteo", run, availableAt: run, chunks: [], previousRuns: [] } },
      attribution: [],
    };
  }

  /** Metadata lists the 12Z run; the batch endpoint rejects it with the real 400, or `failing` says otherwise. */
  async function setup(published: string, rejectEarlier = false, rejection: Error = new HttpError(400, NOT_AVAILABLE)) {
    const fixtures = await mkdtemp(join(tmpdir(), "ingest-fx-"));
    await writeFixtures(fixtures, "gfs", 12);
    const inner = fixtureSource(fixtures);
    const requested: string[] = [];
    const source: DataSource = {
      runMeta: async () => ({ init: NEWEST, availableAt: new Date("2026-12-07T16:00:00Z") }),
      batch: (model, run, chunk, i, w, pts) => {
        requested.push(run.toISOString());
        if (run.getTime() === NEWEST.getTime() || rejectEarlier) return Promise.reject(rejection);
        return inner.batch(model, run, chunk, i, w, pts);
      },
    };
    const store: Store = {
      readManifest: async () => manifestWith(published),
      putRunFile: vi.fn(async (p: string) => `https://b.example/${p}`),
      putManifest: vi.fn(async () => {}),
      deleteUrls: vi.fn(async () => {}),
    };
    const now = new Date("2026-12-07T22:00:00Z"); // far past the 10 minute availability delay
    const args = parseArgs(["--dry-run", "--max-points", "12", "--model", "gfs"]);
    return { args: { ...args, dryRun: false }, deps: { source, store, now: () => now, fetch } as Deps, store, requested };
  }

  it("recognises the Open-Meteo 400 but not other client errors", () => {
    expect(isRunNotReady(new HttpError(400, NOT_AVAILABLE))).toBe(true);
    expect(isRunNotReady(new HttpError(400, 'HTTP 400: {"error":true,"reason":"Cannot initialize SurfacePressureAndHeightVariable"}'))).toBe(false);
    expect(isRunNotReady(new HttpError(429, "HTTP 429: Daily API request limit exceeded"))).toBe(false);
    expect(isRunNotReady(new Error("gfs: only 0.0% of cells are finite"))).toBe(true);
    expect(isRunNotReady(new Error("fetch failed"))).toBe(false);
  });

  it("exits 0 and leaves the published run live when the run before is already published", async () => {
    const { args, deps, store, requested } = await setup("2026-12-07T00:00Z");
    expect(await runIngest(args, {}, deps)).toBe(0);
    expect(requested).toEqual([NEWEST.toISOString()]); // tried the newest run once, then found nothing newer
    expect(store.putRunFile).not.toHaveBeenCalled();
    expect(store.putManifest).not.toHaveBeenCalled();
  }, 30_000);

  it("publishes the run before it when that one is newer than the published run", async () => {
    const { args, deps, store, requested } = await setup("2026-12-06T12:00Z");
    expect(await runIngest(args, {}, deps)).toBe(0);
    expect(requested).toContain("2026-12-07T00:00:00.000Z");
    const [manifest] = (store.putManifest as unknown as { mock: { calls: [Manifest][] } }).mock.calls[0];
    expect(manifest.models.gfs!.run).toBe("2026-12-07T00:00Z");
  }, 30_000);

  it("still exits 1 when the run before it is not available either", async () => {
    const { args, deps, store } = await setup("2026-12-06T12:00Z", true);
    expect(await runIngest(args, {}, deps)).toBe(1);
    expect(store.putManifest).not.toHaveBeenCalled();
  }, 30_000);

  it("does not fall back on other errors such as a rate limit", async () => {
    const { args, deps, requested } = await setup("2026-12-06T12:00Z", false, new HttpError(429, "HTTP 429: limit"));
    expect(await runIngest(args, {}, deps)).toBe(1);
    expect(requested).toEqual([NEWEST.toISOString()]);
  }, 30_000);
});
