/**
 * Proves the Open-Meteo path still produces byte-identical TCF output. The expected SHA-256 values were
 * recorded from the pipeline before the PointSource refactor (T2) using exactly this synthetic fixture;
 * if TCF encoding or the Open-Meteo aggregation changes on purpose, re-record them deliberately.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Manifest } from "../../src/lib/manifest";
import { CHUNKS, chunkGrid, fetchWindow } from "./build";
import { parseArgs } from "./cli";
import { gridPoints, splitBatches } from "./grid";
import { MAX_BATCH_POINTS } from "./openmeteo";
import { runIngest } from "./pipeline";
import { dirStore } from "./store";
import { openMeteoFixtureDeps } from "./testSupport";

const RUN = new Date("2026-12-07T00:00:00Z");
const NOW = new Date("2026-12-07T12:00:00Z");

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/** Deterministic, cell- and hour-dependent synthetic Open-Meteo response (not constant, so the hash means something). */
function response(batch: { lat: number; lon: number }[], from: number, to: number, ecmwf: boolean): unknown {
  const time = Array.from({ length: to - from + 1 }, (_, i) => new Date(RUN.getTime() + (from + i) * 3_600_000).toISOString().slice(0, 16));
  const loc = (p: { lat: number; lon: number }) => {
    const wave = (h: number, k: number) => Math.abs(Math.sin(p.lat * 0.7 + p.lon * 1.3 + h * 0.11 * k));
    const hours = Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const hourly: Record<string, unknown> = {
      time,
      precipitation: hours.map((h) => Math.round(wave(h, 1) * 30) / 10),
      snowfall: hours.map((h) => Math.round(wave(h, 2) * 12) / 10),
      freezing_level_height: hours.map((h) => (ecmwf ? null : Math.round(1000 + wave(h, 3) * 1500))),
    };
    if (ecmwf) {
      for (const [level, t, z] of [[1000, 9, 110], [925, 5, 760], [850, -2, 1470], [700, -11, 3010]]) {
        hourly[`temperature_${level}hPa`] = hours.map((h) => Math.round((t + wave(h, 4) * 4) * 10) / 10);
        hourly[`geopotential_height_${level}hPa`] = hours.map((h) => z + Math.round(wave(h, 5) * 20));
      }
    }
    return { hourly };
  };
  return batch.map(loc);
}

async function writeFixtures(dir: string, model: "ecmwf" | "gfs"): Promise<void> {
  const secs = (d: Date) => d.getTime() / 1000;
  await writeFile(
    join(dir, `${model}-meta.json`),
    JSON.stringify({ last_run_initialisation_time: secs(RUN), last_run_availability_time: secs(new Date("2026-12-07T08:05:00Z")) }),
  );
  for (const def of CHUNKS) {
    const w = fetchWindow(def);
    for (const [i, batch] of splitBatches(gridPoints(chunkGrid(def)), MAX_BATCH_POINTS).entries()) {
      await writeFile(join(dir, `${model}-${def.name}-${i}.json`), JSON.stringify(response(batch, w.fromHour, w.toHour, model === "ecmwf")));
    }
  }
}

/** SHA-256 of the uncompressed TCF of each chunk (gzip output may differ between zlib builds, the TCF may not). */
const EXPECTED: Record<string, string[]> = {
  ecmwf: ["0a326a179e10f53d4d0afb39cd00dfa7e5f1f65e8932d81d319e77876ea4875f", "54fb11e04e9088b64c26468783e6e2d733bf30403f863ddfc6c9b148bb074cac"],
  gfs: ["cddcddedf3b1b1baf2387de3a9fc85a0a08ccd58f9a2afd74db064291b121f5e", "d7d46194b8740ebe9c32dd331adafacfd92068cbdddcd40716d2ad39a87aed99"],
};

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("Open-Meteo output is byte-identical", () => {
  for (const model of ["ecmwf", "gfs"] as const) {
    it(`${model}: TCF chunks`, async () => {
      const fixtures = await mkdtemp(join(tmpdir(), "golden-fx-"));
      const out = await mkdtemp(join(tmpdir(), "golden-out-"));
      await writeFixtures(fixtures, model);
      const args = parseArgs(["--dry-run", "--fixture", fixtures, "--out", out, "--model", model]);
      expect(await runIngest(args, {}, openMeteoFixtureDeps(fixtures, dirStore(out), NOW))).toBe(0);
      const manifest = JSON.parse(await readFile(join(out, "manifest/latest.json"), "utf8")) as Manifest;
      const hashes = await Promise.all(manifest.models[model]!.chunks.map(async (c) => sha(gunzipSync(await readFile(join(out, c.url))))));
      expect(hashes).toEqual(EXPECTED[model]);
      // The production manifest entry keeps its shape and labels.
      expect(manifest.models[model]!.source).toBe("open-meteo");
      expect(manifest.attribution).toEqual(["open-meteo", "ecmwf", "noaa"]);
      expect(manifest.models[model]!.label).toBe(model === "ecmwf" ? "ECMWF IFS 0.25°" : "GFS 0.11°");
    }, 60_000);
  }
});
