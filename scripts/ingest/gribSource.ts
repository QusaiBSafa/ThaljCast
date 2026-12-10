/**
 * Point source for the direct-GRIB pipeline: reads what scripts/grib/fetch.py wrote and turns it into the same
 * hourly per-point series the Open-Meteo source yields, so aggregation, validation, TCF packing and publishing are
 * shared. Layout (written by scripts/grib/output.py):
 *
 *   <dir>/<model>/<YYYYMMDDHH>/meta.json   { format:1, model, run, availableAt, grid, vars:{name:{unit,hours}},
 *                                            offsets:{"name/hour": byte offset in fields.f32}, ... }
 *   <dir>/<model>/<YYYYMMDDHH>/fields.f32  little-endian float32, ny*nx per field, row 0 = north edge, NaN = missing
 *
 * Variables: precip_acc and snow_acc (mm of water, accumulated from run start), t<hPa> (degC), gh<hPa> (m). A model
 * without a native snowfall field (possible for GEM and ICON) has `layers: ["rain"]` in meta.json and no snow_acc.
 * Everything here is strict: a missing native hour, a missing variable, wrong units or a different grid is an
 * error and the run is not published (the previous run stays live).
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelId } from "../../src/lib/manifest";
import type { LayerId } from "../../src/lib/models";
import { SNOW_CM_PER_MM, type ChunkDef } from "./build";
import type { Args } from "./cli";
import { freezingLevel, PRESSURE_LEVELS_HPA } from "./freezing";
import { makeGrid } from "./grid";
import { MAX_HOUR, type ModelDef, type PointHourly } from "./openmeteo";
import type { PointSource } from "./pipeline";
import { formatRun, parseRun, runKey, type RunMeta } from "./runs";

export const GRIB_LABELS: Record<ModelId, string> = {
  ecmwf: "ECMWF IFS 0.25°",
  gfs: "GFS 0.25°",
  icon: "DWD ICON 13 km",
  gem: "GEM 15 km (GDPS)",
};

/** A decrease in an accumulation up to this size (mm) is rounding noise and becomes 0; a larger one is an error. */
export const MAX_NEGATIVE_INCREMENT_MM = 0.05;

export interface GribMeta {
  format: number;
  model: string;
  run: string;
  availableAt: string;
  /** Map layers the model can provide; absent = both. ["rain"]: no snow_acc in this run. */
  layers?: string[];
  grid: { lat0: number; lon0: number; dlat: number; dlon: number; ny: number; nx: number };
  vars: Record<string, { unit: string; hours: number[] }>;
  offsets: Record<string, number>;
}

export interface GribRun {
  meta: GribMeta;
  /** Copy of one field (ny*nx values). Throws if the variable or hour is not in the run. */
  field(name: string, hour: number): Float32Array;
}

// --------------------------------------------------------------------------- native schedules

const range = (from: number, to: number, step: number): number[] => {
  const out: number[] = [];
  for (let h = from; h <= to; h += step) out.push(h);
  return out;
};

/**
 * Native schedule of each model: hours with accumulated precipitation (= the end of every native interval), hours at
 * which pressure-level fields must be present (the chunk end hours; ECMWF: every native step), and chunk end hours the
 * model has no native data for (frzlvl is interpolated there). Forecast ranges: GFS and ECMWF 360 h, GEM 240 h, ICON 180 h.
 */
interface Schedule {
  precip: number[];
  levels: number[];
  interpolated: number[];
}

const SCHEDULES: Record<ModelId, Schedule> = {
  gfs: { precip: [...range(1, 120, 1), ...range(123, MAX_HOUR, 3)], levels: [...range(3, 168, 3), ...range(174, MAX_HOUR, 6)], interpolated: [] },
  ecmwf: { precip: [...range(3, 144, 3), ...range(150, MAX_HOUR, 6)], levels: [...range(3, 144, 3), ...range(150, MAX_HOUR, 6)], interpolated: [147, 153, 159, 165] },
  // GEM: 3-hourly files exist to 240 h; ICON: hourly to 78 h and 3-hourly to 180 h, so every multiple of 3 exists.
  gem: { precip: range(3, 240, 3), levels: [...range(3, 168, 3), ...range(174, 240, 6)], interpolated: [] },
  icon: { precip: range(3, 180, 3), levels: [...range(3, 168, 3), ...range(174, 180, 6)], interpolated: [] },
};

/** Hours at which the model publishes accumulated precipitation (also the end of every native interval). */
export function nativePrecipHours(model: ModelId): number[] {
  return [...SCHEDULES[model].precip];
}

/** Hours at which pressure-level fields must be present. */
export function requiredLevelHours(model: ModelId): number[] {
  return [...SCHEDULES[model].levels];
}

/** Chunk end hours that the model has no native data for; frzlvl is interpolated there. */
function interpolatedLevelHours(model: ModelId): number[] {
  return SCHEDULES[model].interpolated;
}

/** The layers a run offers: meta.json's `layers`, default both. Anything unreadable is an error. */
export function runLayers(meta: Pick<GribMeta, "layers">): LayerId[] {
  if (meta.layers === undefined) return ["snow", "rain"];
  const ok = Array.isArray(meta.layers) && meta.layers.length > 0 && meta.layers.every((l) => l === "snow" || l === "rain");
  if (!ok || !meta.layers.includes("rain")) throw new Error(`meta.json layers ${JSON.stringify(meta.layers)}: expected a list of "snow" and "rain" that includes "rain"`);
  return [...new Set(meta.layers as LayerId[])];
}

// --------------------------------------------------------------------------- reading

export async function loadGribRun(dir: string): Promise<GribRun> {
  if (new Uint8Array(new Uint32Array([1]).buffer)[0] !== 1) throw new Error("GRIB fields are little-endian float32; this machine is big-endian");
  const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8")) as GribMeta;
  if (meta.format !== 1) throw new Error(`${dir}: meta.json format ${meta.format}, expected 1`);
  if (!meta.grid || !meta.vars || !meta.offsets) throw new Error(`${dir}: meta.json is missing grid, vars or offsets`);
  const buf = await readFile(join(dir, "fields.f32"));
  const cells = meta.grid.ny * meta.grid.nx;
  return {
    meta,
    field(name, hour) {
      const off = meta.offsets[`${name}/${hour}`];
      if (typeof off !== "number") throw new Error(`GRIB run has no field ${name} at hour ${hour}`);
      if (!Number.isInteger(off) || off < 0 || off + cells * 4 > buf.length) throw new Error(`field ${name}/${hour}: offset ${off} is outside fields.f32 (${buf.length} bytes)`);
      // copy: Buffer slices need not be 4-byte aligned
      return new Float32Array(buf.buffer.slice(buf.byteOffset + off, buf.byteOffset + off + cells * 4));
    },
  };
}

/** Newest run directory of the model under dir (names are YYYYMMDDHH), or null if there is none. */
export async function newestRunDir(dir: string, model: ModelId): Promise<string | null> {
  let names: string[];
  try {
    names = await readdir(join(dir, model));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const keys = names.filter((n) => /^\d{10}$/.test(n)).sort().reverse();
  for (const k of keys) {
    try {
      await readFile(join(dir, model, k, "meta.json"));
      return k;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return null;
}

// --------------------------------------------------------------------------- checks and cell selection

const EXPECTED_UNITS: Record<string, string> = { precip_acc: "mm", snow_acc: "mm" };
for (const l of PRESSURE_LEVELS_HPA) {
  EXPECTED_UNITS[`t${l}`] = "C";
  EXPECTED_UNITS[`gh${l}`] = "m";
}

/** Throws unless the run has every variable, in the right unit, at every hour the chunks need. */
export function validateRun(run: GribRun, model: ModelId): void {
  const { meta } = run;
  if (meta.model !== model) throw new Error(`meta.json is for model ${meta.model}, expected ${model}`);
  const need = (name: string, hours: number[]): void => {
    const v = meta.vars[name];
    if (!v) throw new Error(`GRIB run has no variable ${name}`);
    if (v.unit !== EXPECTED_UNITS[name]) throw new Error(`${name}: unit ${v.unit}, expected ${EXPECTED_UNITS[name]}`);
    const have = new Set(v.hours);
    const missing = hours.filter((h) => !have.has(h));
    if (missing.length > 0) {
      throw new Error(`${name}: ${missing.length} required hours missing (e.g. ${missing.slice(0, 6).join(", ")}); the run is incomplete`);
    }
  };
  const layers = runLayers(meta);
  need("precip_acc", nativePrecipHours(model));
  if (layers.includes("snow")) need("snow_acc", nativePrecipHours(model));
  else if (meta.vars.snow_acc) throw new Error('meta.json says layers ["rain"] but has snow_acc');
  const levelHours = requiredLevelHours(model);
  for (const l of PRESSURE_LEVELS_HPA) {
    need(`t${l}`, levelHours);
    need(`gh${l}`, levelHours);
  }
}

/**
 * Source-grid cell index of every cell of a chunk grid (TCF order). The run's grid must be exactly the 0.25 degree
 * TCF grid; a 0.5 degree chunk takes every second row and column (its points are a subset of the 0.25 ones).
 */
export function chunkCells(grid: GribMeta["grid"], def: ChunkDef): number[] {
  const base = makeGrid(0.25);
  for (const k of ["lat0", "lon0", "dlat", "dlon", "ny", "nx"] as const) {
    if (Math.abs(grid[k] - base[k]) > 1e-9) throw new Error(`GRIB grid ${k}=${grid[k]} differs from the 0.25° TCF grid (${base[k]})`);
  }
  const ratio = def.gridStep / 0.25;
  if (!Number.isInteger(ratio) || ratio < 1) throw new Error(`chunk grid ${def.gridStep}° is not a multiple of 0.25°`);
  const target = makeGrid(def.gridStep);
  const cells: number[] = [];
  for (let iy = 0; iy < target.ny; iy++) for (let ix = 0; ix < target.nx; ix++) cells.push(iy * ratio * grid.nx + ix * ratio);
  return cells;
}

// --------------------------------------------------------------------------- derivation

const newSeries = (): Float32Array => new Float32Array(MAX_HOUR + 1).fill(NaN);

/**
 * Hourly series for the selected source cells.
 *  - precip: de-accumulate precip_acc between native hours and spread each interval evenly over its hours (mm/h);
 *    this keeps every bucket sum exact where the chunk step is a whole number of native intervals, and splits a
 *    6 h ECMWF amount 50/50 over two 3 h chunk steps (144-168 h).
 *  - snow: the same with snow_acc, converted from mm water equivalent to cm of snow (x0.7, as production).
 *  - frzlvl: freezingLevel() at the hours with pressure-level data; ECMWF's 147/153/159/165 h are the midpoint of
 *    their neighbours (linear in time).
 * A small negative increment (> -0.05 mm) is clamped to 0; a larger one throws.
 */
export function derivePoints(run: GribRun, model: ModelId, cells: number[]): PointHourly[] {
  const points: PointHourly[] = cells.map(() => ({ precip: newSeries(), snow: newSeries(), frzlvl: newSeries() }));

  const spread = (accName: string, target: "precip" | "snow", scale: number): void => {
    const hours = [...run.meta.vars[accName].hours].sort((a, b) => a - b).filter((h) => h <= MAX_HOUR);
    let prevHour = 0;
    let prev: Float32Array | null = null; // null = accumulation 0 at hour 0
    for (const h of hours) {
      const acc = run.field(accName, h);
      const span = h - prevHour;
      if (span < 1) throw new Error(`${accName}: hours are not increasing at ${h}`);
      cells.forEach((src, c) => {
        const inc = acc[src] - (prev ? prev[src] : 0);
        let v = inc;
        if (inc < 0) {
          if (inc < -MAX_NEGATIVE_INCREMENT_MM) throw new Error(`${accName}: accumulation decreases by ${(-inc).toFixed(3)} mm at hour ${h} (cell ${src}); not an accumulation from run start`);
          v = 0;
        }
        const perHour = (v / span) * scale;
        const series = points[c][target];
        for (let k = prevHour + 1; k <= h; k++) series[k] = perHour;
      });
      prevHour = h;
      prev = acc;
    }
  };
  spread("precip_acc", "precip", 1);
  if (run.meta.vars.snow_acc) spread("snow_acc", "snow", SNOW_CM_PER_MM); // absent for a rain-only model: stays NaN, never estimated

  const levelHours = [...new Set(requiredLevelHours(model).filter((h) => run.meta.vars.t1000?.hours.includes(h)))];
  for (const h of levelHours) {
    const t = PRESSURE_LEVELS_HPA.map((l) => run.field(`t${l}`, h));
    const z = PRESSURE_LEVELS_HPA.map((l) => run.field(`gh${l}`, h));
    cells.forEach((src, c) => {
      points[c].frzlvl[h] = freezingLevel(t.map((a) => a[src]), z.map((a) => a[src]));
    });
  }
  for (const h of interpolatedLevelHours(model)) {
    for (const p of points) {
      const a = p.frzlvl[h - 3];
      const b = p.frzlvl[h + 3];
      p.frzlvl[h] = Number.isFinite(a) && Number.isFinite(b) ? (a + b) / 2 : NaN;
    }
  }
  return points;
}

// --------------------------------------------------------------------------- the source

/** PointSource over a directory written by scripts/grib/fetch.py. */
export function gribPointSource(dir: string): PointSource {
  const cache = new Map<string, Promise<GribRun>>();
  const load = (model: ModelId, key: string): Promise<GribRun> => {
    const id = `${model}/${key}`;
    let p = cache.get(id);
    if (!p) {
      p = loadGribRun(join(dir, model, key)).then((run) => {
        if (parseRun(run.meta.run).getTime() !== parseRun(`${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)}T${key.slice(8, 10)}:00Z`).getTime()) {
          throw new Error(`${id}: meta.json says run ${run.meta.run}`);
        }
        validateRun(run, model);
        return run;
      });
      cache.set(id, p);
    }
    return p;
  };
  return {
    kind: "grib",
    label: (model: ModelDef) => GRIB_LABELS[model.id],
    async runMeta(model: ModelDef): Promise<RunMeta | null> {
      const key = await newestRunDir(dir, model.id);
      if (!key) return null;
      const run = await load(model.id, key);
      const init = parseRun(run.meta.run);
      const availableAt = parseRun(run.meta.availableAt);
      if (Number.isNaN(init.getTime()) || Number.isNaN(availableAt.getTime())) throw new Error(`${model.id}/${key}: unreadable run or availableAt in meta.json`);
      return { init, availableAt, layers: runLayers(run.meta) };
    },
    async chunkPoints(model: ModelDef, run: Date, def: ChunkDef, args: Args): Promise<PointHourly[]> {
      const grib = await load(model.id, runKey(run));
      const cells = chunkCells(grib.meta.grid, def).slice(0, args.maxPoints);
      console.log(`${model.id} ${def.name}: GRIB ${formatRun(run)}, ${cells.length} cells from ${grib.meta.vars.precip_acc.hours.length} native steps`);
      return derivePoints(grib, model.id, cells);
    },
  };
}
