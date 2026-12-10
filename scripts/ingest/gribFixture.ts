/**
 * SYNTHETIC GRIB-run fixtures: writes meta.json + fields.f32 in the format of scripts/grib/output.py, with the
 * real 0.25 degree 39x31 grid and every hour the pipeline requires. The numbers are made up (a smooth pattern with
 * rain and snow in the north); they exercise the TS code, they are not forecasts and not recorded data.
 *
 *   npx tsx scripts/ingest/gribFixture.ts <dir> [--run YYYYMMDDHH] [--model ecmwf|gfs|icon|gem]... [--all]
 *       [--rain-only <model>]... [--available YYYY-MM-DDTHH:MMZ]
 *
 * Default: ecmwf and gfs. --all writes all four models. --rain-only makes a model like one without a native snowfall
 * field (no snow_acc, layers ["rain"]).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isModelId, MODEL_ORDER, type LayerId, type ModelId } from "../../src/lib/models";
import { PRESSURE_LEVELS_HPA } from "./freezing";
import { makeGrid } from "./grid";
import { nativePrecipHours, requiredLevelHours, type GribMeta } from "./gribSource";
import { formatRun, parseRun, runKey } from "./runs";

export interface FixtureOptions {
  model: ModelId;
  run: Date;
  availableAt?: Date;
  /** Multiplies the precipitation (default 1). */
  precipScale?: number;
  /** Drop these hours from precip_acc to make an incomplete run. */
  dropPrecipHours?: number[];
  /** Layers the model offers (default both). ["rain"]: no snow_acc, like a model without a native snowfall field. */
  layers?: LayerId[];
}

/** Share of the fixture's precipitation that is snow (water equivalent) north of row 20. */
export const FIXTURE_SNOW_FRACTION = 0.6;

/** Cell-dependent wetness 0.2..1.2 (wetter towards the north-west). */
export function wetness(iy: number, ix: number, ny: number, nx: number): number {
  return 0.2 + (1 - iy / (ny - 1)) * 0.6 + (1 - ix / (nx - 1)) * 0.4;
}

/** Accumulated precipitation in mm after `hour` hours at a cell with the given wetness. */
export function fixturePrecipAcc(hour: number, wet: number, scale = 1): number {
  // strictly increasing in `hour` (derivative 0.4 + 0.25 sin(hour/20) > 0), as an accumulation must be
  return scale * wet * (0.4 * hour + 5 * (1 - Math.cos(hour / 20)));
}

export async function writeGribFixture(dir: string, opts: FixtureOptions): Promise<string> {
  const { model, run } = opts;
  const grid = makeGrid(0.25);
  const cells = grid.ny * grid.nx;
  const precipHours = nativePrecipHours(model).filter((h) => !(opts.dropPrecipHours ?? []).includes(h));
  const levelHours = requiredLevelHours(model);

  const layers = opts.layers ?? ["snow", "rain"];
  const hasSnow = layers.includes("snow");
  const vars: GribMeta["vars"] = { precip_acc: { unit: "mm", hours: precipHours } };
  if (hasSnow) vars.snow_acc = { unit: "mm", hours: precipHours };
  for (const l of PRESSURE_LEVELS_HPA) {
    vars[`t${l}`] = { unit: "C", hours: levelHours };
    vars[`gh${l}`] = { unit: "m", hours: levelHours };
  }
  const baseT: Record<number, number> = { 1000: 8, 925: 4, 850: -4, 700: -12 };
  const baseZ: Record<number, number> = { 1000: 110, 925: 760, 850: 1470, 700: 3010 };

  const chunks: Float32Array[] = [];
  const offsets: Record<string, number> = {};
  let pos = 0;
  const add = (name: string, hour: number, f: (iy: number, ix: number) => number): void => {
    const a = new Float32Array(cells);
    for (let iy = 0; iy < grid.ny; iy++) for (let ix = 0; ix < grid.nx; ix++) a[iy * grid.nx + ix] = f(iy, ix);
    offsets[`${name}/${hour}`] = pos;
    pos += a.byteLength;
    chunks.push(a);
  };
  for (const h of precipHours) {
    add("precip_acc", h, (iy, ix) => fixturePrecipAcc(h, wetness(iy, ix, grid.ny, grid.nx), opts.precipScale));
    // snow water equivalent: 60% of the precipitation in the north, none south of row 20
    if (hasSnow) add("snow_acc", h, (iy, ix) => (iy < 20 ? FIXTURE_SNOW_FRACTION : 0) * fixturePrecipAcc(h, wetness(iy, ix, grid.ny, grid.nx), opts.precipScale));
  }
  for (const h of levelHours) {
    for (const l of PRESSURE_LEVELS_HPA) {
      add(`t${l}`, h, (iy) => baseT[l] + iy * 0.1 - Math.sin(h / 20));
      add(`gh${l}`, h, (iy, ix) => baseZ[l] + ix * 0.5);
    }
  }

  const meta = {
    format: 1,
    model,
    run: formatRun(run),
    availableAt: formatRun(opts.availableAt ?? new Date(run.getTime() + 6 * 3_600_000)),
    fetchedAt: "2026-12-08T00:00:00Z",
    layers,
    source: "synthetic fixture (scripts/ingest/gribFixture.ts)",
    grid: { lat0: grid.lat0, lon0: grid.lon0, dlat: grid.dlat, dlon: grid.dlon, ny: grid.ny, nx: grid.nx },
    vars,
    offsets,
    notes: { synthetic: true },
  };
  const out = join(dir, model, runKey(run));
  await mkdir(out, { recursive: true });
  const all = new Float32Array(pos / 4);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  await writeFile(join(out, "fields.f32"), Buffer.from(all.buffer));
  await writeFile(join(out, "meta.json"), JSON.stringify(meta, null, 1) + "\n");
  return out;
}

async function main(argv: string[]): Promise<void> {
  const dir = argv[0];
  if (!dir || dir.startsWith("--")) throw new Error("usage: tsx scripts/ingest/gribFixture.ts <dir> [--run YYYYMMDDHH] [--model ecmwf|gfs|icon|gem]... [--all] [--rain-only <model>]... [--available ISO]");
  const opt = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const r = opt("--run") ?? "2026120700";
  if (!/^\d{10}$/.test(r)) throw new Error("--run must be YYYYMMDDHH");
  const run = parseRun(`${r.slice(0, 4)}-${r.slice(4, 6)}-${r.slice(6, 8)}T${r.slice(8, 10)}:00Z`);
  const all = (flag: string): string[] => argv.flatMap((a, k) => (a === flag && argv[k + 1] ? [argv[k + 1]] : []));
  const asModels = (flag: string): ModelId[] =>
    all(flag).map((m) => {
      if (!isModelId(m)) throw new Error(`${flag}: unknown model "${m}"`);
      return m;
    });
  const chosen = asModels("--model");
  const rainOnly = asModels("--rain-only");
  const models: ModelId[] = argv.includes("--all") ? MODEL_ORDER : chosen.length ? chosen : ["ecmwf", "gfs"];
  const available = opt("--available");
  for (const m of models) {
    const out = await writeGribFixture(dir, { model: m, run, availableAt: available ? parseRun(available) : undefined, layers: rainOnly.includes(m) ? ["rain"] : undefined });
    console.log(`wrote ${out}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
