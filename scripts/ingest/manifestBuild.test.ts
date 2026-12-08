import { describe, expect, it } from "vitest";
import type { Manifest, ManifestChunk, ManifestModel } from "../../src/lib/manifest";
import { attributionFor, mergeManifest, type PublishedRun, type PublishedSource } from "./manifestBuild";

const now = new Date("2026-12-07T09:00:00.123Z");

function chunks(model: string, key: string): ManifestChunk[] {
  const base = `https://s.public.blob.vercel-storage.com/runs/${model}/${key}`;
  return [
    { url: `${base}/d01-07.tcf.gz`, fromHour: 0, toHour: 168, stepHours: 3, grid: 0.25, bytes: 1000 },
    { url: `${base}/d08-15.tcf.gz`, fromHour: 168, toHour: 360, stepHours: 6, grid: 0.5, bytes: 200 },
  ];
}

function run(model: "ecmwf" | "gfs", iso: string, key: string, source: PublishedSource = "open-meteo"): PublishedRun {
  return {
    model,
    label: model,
    source,
    run: new Date(iso),
    availableAt: new Date(new Date(iso).getTime() + 8 * 3_600_000),
    chunks: chunks(model, key),
    summary: { maxSnowCm: 14.24, maxRainMm: 60.96 },
  };
}

function modelEntry(model: string, runStr: string, previous: string[]): ManifestModel {
  return { label: model, source: "open-meteo", run: runStr, availableAt: runStr, chunks: [], previousRuns: previous };
}

describe("mergeManifest", () => {
  it("creates a manifest from nothing", () => {
    const { manifest, droppedRuns } = mergeManifest(null, run("ecmwf", "2026-12-07T00:00:00Z", "2026120700"), now);
    expect(manifest.schema).toBe(1);
    expect(manifest.generatedAt).toBe("2026-12-07T09:00:00Z");
    expect(manifest.domain).toEqual({ lat: [27.5, 37], lon: [32.5, 40] });
    expect(Object.keys(manifest.models)).toEqual(["ecmwf"]);
    expect(droppedRuns).toEqual([]);
    const m = manifest.models.ecmwf!;
    expect(m.run).toBe("2026-12-07T00:00Z");
    expect(m.availableAt).toBe("2026-12-07T08:00Z");
    expect(m.previousRuns).toEqual([]);
    expect(m.summary).toEqual({ maxSnowCm: 14.2, maxRainMm: 61 });
    expect(m.chunks).toHaveLength(2);
  });

  it("keeps the other model's entry untouched", () => {
    const gfs = modelEntry("gfs", "2026-12-06T12:00Z", ["2026-12-06T00:00Z"]);
    const existing: Manifest = {
      schema: 1,
      generatedAt: "x",
      domain: { lat: [27.5, 37], lon: [32.5, 40] },
      models: { gfs },
      attribution: [],
    };
    const { manifest } = mergeManifest(existing, run("ecmwf", "2026-12-07T00:00:00Z", "2026120700"), now);
    expect(manifest.models.gfs).toEqual(gfs);
    expect(manifest.models.ecmwf?.run).toBe("2026-12-07T00:00Z");
  });

  it("moves the old current run into previousRuns, newest first", () => {
    const existing: Manifest = {
      schema: 1,
      generatedAt: "x",
      domain: { lat: [27.5, 37], lon: [32.5, 40] },
      models: { ecmwf: modelEntry("ecmwf", "2026-12-06T12:00Z", ["2026-12-06T00:00Z"]) },
      attribution: [],
    };
    const { manifest, droppedRuns } = mergeManifest(existing, run("ecmwf", "2026-12-07T00:00:00Z", "2026120700"), now);
    expect(manifest.models.ecmwf?.previousRuns).toEqual(["2026-12-06T12:00Z", "2026-12-06T00:00Z"]);
    expect(droppedRuns).toEqual([]);
  });

  it("prunes to the last 4 runs: current plus 3 previous", () => {
    const existing: Manifest = {
      schema: 1,
      generatedAt: "x",
      domain: { lat: [27.5, 37], lon: [32.5, 40] },
      models: {
        ecmwf: modelEntry("ecmwf", "2026-12-06T12:00Z", ["2026-12-06T00:00Z", "2026-12-05T12:00Z", "2026-12-05T00:00Z"]),
      },
      attribution: [],
    };
    const { manifest, droppedRuns } = mergeManifest(existing, run("ecmwf", "2026-12-07T00:00:00Z", "2026120700"), now);
    expect(manifest.models.ecmwf?.previousRuns).toEqual(["2026-12-06T12:00Z", "2026-12-06T00:00Z", "2026-12-05T12:00Z"]);
    expect(droppedRuns).toEqual(["2026-12-05T00:00Z"]);
  });

  it("does not list the new run as its own previous run when it is re-published", () => {
    const existing: Manifest = {
      schema: 1,
      generatedAt: "x",
      domain: { lat: [27.5, 37], lon: [32.5, 40] },
      models: { ecmwf: modelEntry("ecmwf", "2026-12-07T00:00Z", ["2026-12-06T12:00Z"]) },
      attribution: [],
    };
    const { manifest } = mergeManifest(existing, run("ecmwf", "2026-12-07T00:00:00Z", "2026120700"), now);
    expect(manifest.models.ecmwf?.previousRuns).toEqual(["2026-12-06T12:00Z"]);
  });

  it("drops demo models and the demo flag", () => {
    const existing: Manifest = {
      schema: 1,
      generatedAt: "x",
      demo: true,
      domain: { lat: [27.5, 37], lon: [32.5, 40] },
      models: { gfs: modelEntry("gfs", "2026-12-07T00:00Z", []) },
      attribution: ["demo"],
    };
    const { manifest } = mergeManifest(existing, run("ecmwf", "2026-12-07T00:00:00Z", "2026120700"), now);
    expect(manifest.demo).toBeUndefined();
    expect(Object.keys(manifest.models)).toEqual(["ecmwf"]);
  });
});

describe("source and attribution", () => {
  it("records the source and keeps today's attribution for Open-Meteo runs", () => {
    const { manifest } = mergeManifest(null, run("ecmwf", "2026-12-07T00:00:00Z", "2026120700"), now);
    expect(manifest.models.ecmwf?.source).toBe("open-meteo");
    expect(manifest.attribution).toEqual(["open-meteo", "ecmwf", "noaa"]);
  });

  it("lists only ECMWF and NOAA when every model comes from GRIB", () => {
    const first = mergeManifest(null, run("ecmwf", "2026-12-07T00:00:00Z", "2026120700", "grib"), now).manifest;
    const { manifest } = mergeManifest(first, run("gfs", "2026-12-07T00:00:00Z", "2026120700", "grib"), now);
    expect(manifest.models.gfs?.source).toBe("grib");
    expect(manifest.attribution).toEqual(["ecmwf", "noaa"]);
  });

  it("is the union when sources are mixed", () => {
    const first = mergeManifest(null, run("ecmwf", "2026-12-07T00:00:00Z", "2026120700", "grib"), now).manifest;
    const { manifest } = mergeManifest(first, run("gfs", "2026-12-07T00:00:00Z", "2026120700", "open-meteo"), now);
    expect(manifest.attribution).toEqual(["open-meteo", "ecmwf", "noaa"]);
  });

  it("attributionFor ignores unknown sources", () => {
    expect(attributionFor({ gfs: { label: "x", source: "mystery", run: "r", availableAt: "a", chunks: [] } })).toEqual([]);
  });
});
