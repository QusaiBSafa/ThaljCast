import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Args, Env } from "./cli";
import type { ModelId } from "../../src/lib/manifest";
import { chunkGrid, fetchWindow, type ChunkDef } from "./build";
import { getJson, type HttpDeps } from "./http";
import { freezingLevel, PRESSURE_LEVELS_HPA } from "./freezing";
import { callWeight, type Pacer } from "./pacing";
import { apiRunParam, estimateRunMeta, type RunMeta } from "./runs";
import { gridPoints, splitBatches, type Point } from "./grid";
import type { PointSource } from "./pipeline";

const SINGLE_RUNS_URL = "https://single-runs-api.open-meteo.com/v1/forecast";
const META_BASE_URL = "https://api.open-meteo.com/data";
export const MAX_HOUR = 360;
export const MAX_BATCH_POINTS = 250;

export interface ModelDef {
  id: ModelId;
  label: string;
  /** Value of the `models` parameter. UNVERIFIED: the docs pages do not list it; override with OPENMETEO_MODEL_<ID>. */
  apiModel: string;
  /** Directory name in the metadata URL. UNVERIFIED. */
  metaDomain: string;
  /** Also request pressure-level T and Z, to derive the freezing level where freezing_level_height is null. */
  pressureFallback: boolean;
  /** Assumed publication delay, used only if the metadata endpoint fails. */
  fallbackDelayHours: number;
}

/** The two models the Open-Meteo API path (production) serves. ICON and GEM exist only in the direct GRIB pipeline. */
export type OpenMeteoModelId = "ecmwf" | "gfs";

/** ModelDef of a GRIB-only model: it has no Open-Meteo identity, and the Open-Meteo source refuses it. */
function directOnlyDef(id: ModelId): ModelDef {
  return { id, label: id, apiModel: "", metaDomain: "", pressureFallback: false, fallbackDelayHours: 0 };
}

export function getModel(id: ModelId, env: Env): ModelDef {
  if (id !== "ecmwf" && id !== "gfs") return directOnlyDef(id);
  const defs: Record<OpenMeteoModelId, ModelDef> = {
    ecmwf: {
      id: "ecmwf",
      label: "ECMWF IFS 0.25°",
      apiModel: "ecmwf_ifs025",
      metaDomain: "ecmwf_ifs025",
      pressureFallback: true,
      fallbackDelayHours: 8,
    },
    gfs: {
      id: "gfs",
      label: "GFS 0.11°",
      // gfs025 has no precipitation or snowfall (live run: both entirely null); only the 0.11° model
      // (gfs013) has them. It has no freezing_level_height, so derive it from pressure levels as for ECMWF.
      apiModel: "gfs013",
      metaDomain: "ncep_gfs025",
      pressureFallback: true,
      fallbackDelayHours: 6,
    },
  };
  const def = defs[id];
  return { ...def, apiModel: env[`OPENMETEO_MODEL_${id.toUpperCase()}`] || def.apiModel };
}

/** Hourly values of one grid point, indexed by forecast hour 0..MAX_HOUR (NaN = unknown). */
export interface PointHourly {
  precip: Float32Array;
  snow: Float32Array;
  frzlvl: Float32Array;
}

export interface FetchWindow {
  fromHour: number;
  toHour: number;
}

export function hourlyVariables(model: ModelDef): string[] {
  const vars = ["precipitation", "snowfall", "freezing_level_height"];
  if (model.pressureFallback) {
    for (const l of PRESSURE_LEVELS_HPA) vars.push(`temperature_${l}hPa`, `geopotential_height_${l}hPa`);
  }
  return vars;
}

export function buildUrl(model: ModelDef, run: Date, window: FetchWindow, points: Point[]): string {
  const params = new URLSearchParams({
    latitude: points.map((p) => p.lat).join(","),
    longitude: points.map((p) => p.lon).join(","),
    hourly: hourlyVariables(model).join(","),
    models: model.apiModel,
    run: apiRunParam(run),
    // The Single Runs API rejects start_hour/end_hour (HTTP 400, "must not be set"), so ask for every hour
    // up to the end of the window; parseLocation aligns by timestamp and ignores hours outside the window.
    forecast_hours: String(window.toHour),
    timezone: "GMT",
    cell_selection: "nearest",
    // One "nan" per coordinate (the API requires equal lengths): use the model cell as is, no elevation downscaling.
    elevation: points.map(() => "nan").join(","),
  });
  return `${SINGLE_RUNS_URL}?${params.toString()}`;
}

/** Call weight of one batch request; see callWeight for the formula. */
export function batchWeight(model: ModelDef, window: FetchWindow, nPoints: number): number {
  const days = window.toHour / 24;
  return callWeight(nPoints, hourlyVariables(model).length, days);
}

type HourlyJson = { time?: string[] } & Record<string, (number | null)[] | string[] | undefined>;

function numericSeries(hourly: HourlyJson, name: string): (number | null)[] {
  return (hourly[name] as (number | null)[] | undefined) ?? [];
}

/** `nonNegative`: accumulations from differenced model fields can come out slightly below zero (-0.09 mm). */
function fill(target: Float32Array, hours: number[], values: (number | null)[], nonNegative = false): void {
  for (let i = 0; i < hours.length; i++) {
    const v = values[i];
    if (hours[i] >= 0 && typeof v === "number") target[hours[i]] = nonNegative && v < 0 && v > -1 ? 0 : v;
  }
}

/** One line describing a raw response (first location), for the log when a run looks empty. */
export function describeResponse(json: unknown): string {
  const loc = (Array.isArray(json) ? json[0] : json) as { hourly?: HourlyJson } | undefined;
  const h = loc?.hourly;
  if (!h?.time) return "no hourly data in the response";
  const counts = Object.keys(h)
    .filter((k) => k !== "time")
    .map((k) => `${k}=${(h[k] as unknown[]).filter((v) => typeof v === "number").length}`)
    .join(" ");
  return `${h.time.length} hours ${h.time[0]}..${h.time[h.time.length - 1]}, non-null: ${counts}`;
}

function parseLocation(loc: { hourly?: HourlyJson }, run: Date, model: ModelDef): PointHourly {
  const hourly = loc.hourly;
  if (!hourly?.time) throw new Error("response location has no hourly data");
  // Align by timestamp, not by position, so the series start does not matter.
  const hours = hourly.time.map((t) => {
    const h = (Date.parse(`${t}Z`) - run.getTime()) / 3_600_000;
    return Number.isInteger(h) && h >= 0 && h <= MAX_HOUR ? h : -1;
  });
  const point: PointHourly = {
    precip: new Float32Array(MAX_HOUR + 1).fill(NaN),
    snow: new Float32Array(MAX_HOUR + 1).fill(NaN),
    frzlvl: new Float32Array(MAX_HOUR + 1).fill(NaN),
  };
  fill(point.precip, hours, numericSeries(hourly, "precipitation"), true);
  fill(point.snow, hours, numericSeries(hourly, "snowfall"), true);
  fill(point.frzlvl, hours, numericSeries(hourly, "freezing_level_height"));
  if (model.pressureFallback) deriveFreezingLevel(point.frzlvl, hours, hourly);
  return point;
}

function deriveFreezingLevel(frzlvl: Float32Array, hours: number[], hourly: HourlyJson): void {
  const temps = PRESSURE_LEVELS_HPA.map((l) => numericSeries(hourly, `temperature_${l}hPa`));
  const heights = PRESSURE_LEVELS_HPA.map((l) => numericSeries(hourly, `geopotential_height_${l}hPa`));
  for (let i = 0; i < hours.length; i++) {
    const h = hours[i];
    if (h < 0 || Number.isFinite(frzlvl[h])) continue;
    const t = temps.map((s) => s[i] ?? NaN);
    const z = heights.map((s) => s[i] ?? NaN);
    frzlvl[h] = freezingLevel(t, z);
  }
}

/** Parse a multi-location response. One location returns an object, several return an array. */
export function parseBatch(json: unknown, run: Date, model: ModelDef, expected: number): PointHourly[] {
  const locations = Array.isArray(json) ? json : [json];
  if (locations.length !== expected) {
    throw new Error(`expected ${expected} locations in the response, got ${locations.length}`);
  }
  return locations.map((loc) => parseLocation(loc as { hourly?: HourlyJson }, run, model));
}

/** Where raw API JSON comes from: the network, or recorded files (tests, offline smoke runs). */
export interface DataSource {
  runMeta(model: ModelDef): Promise<RunMeta>;
  batch(model: ModelDef, run: Date, chunkName: string, index: number, window: FetchWindow, points: Point[]): Promise<unknown>;
}

function parseMeta(json: unknown): RunMeta {
  const m = json as { last_run_initialisation_time?: number; last_run_availability_time?: number };
  if (typeof m.last_run_initialisation_time !== "number" || typeof m.last_run_availability_time !== "number") {
    throw new Error("metadata has no last_run_initialisation_time / last_run_availability_time");
  }
  // Documented as Unix timestamps; seconds assumed.
  return { init: new Date(m.last_run_initialisation_time * 1000), availableAt: new Date(m.last_run_availability_time * 1000) };
}

export function networkSource(http: HttpDeps, pacer: Pacer, now: () => Date = () => new Date()): DataSource {
  return {
    async runMeta(model) {
      try {
        // UNVERIFIED URL: the Model Updates page says a metadata API exists but its links were not readable.
        return parseMeta(await getJson(`${META_BASE_URL}/${model.metaDomain}/static/meta.json`, http, []));
      } catch (err) {
        console.warn(`${model.id}: metadata unavailable (${(err as Error).message}); estimating the latest run from the clock`);
        return estimateRunMeta(now(), model.fallbackDelayHours);
      }
    },
    async batch(model, run, _chunkName, _index, window, points) {
      await pacer.acquire(batchWeight(model, window, points.length));
      return getJson(buildUrl(model, run, window, points), http);
    },
  };
}

/**
 * Fixture layout: <dir>/<model>-meta.json (same shape as the metadata endpoint) and
 * <dir>/<model>-<chunk>-<batch index>.json, e.g. ecmwf-d01-07-0.json (raw API responses).
 */
export function fixtureSource(dir: string): DataSource {
  const read = async (name: string) => JSON.parse(await readFile(join(dir, name), "utf8")) as unknown;
  return {
    runMeta: async (model) => parseMeta(await read(`${model.id}-meta.json`)),
    batch: (model, _run, chunkName, index) => read(`${model.id}-${chunkName}-${index}.json`),
  };
}

/** Adapts a raw-JSON DataSource (network or recorded fixtures) to the pipeline's PointSource. */
export function openMeteoPointSource(ds: DataSource): PointSource {
  const only = (model: ModelDef): ModelDef => {
    if (model.apiModel === "") throw new Error(`model ${model.id} is not available from Open-Meteo; use --source grib`);
    return model;
  };
  return {
    kind: "open-meteo",
    runMeta: (model) => ds.runMeta(only(model)),
    label: (model) => model.label,
    async chunkPoints(model: ModelDef, run: Date, def: ChunkDef, args: Args): Promise<PointHourly[]> {
      only(model);
      const points = gridPoints(chunkGrid(def)).slice(0, args.maxPoints);
      const batches = splitBatches(points, MAX_BATCH_POINTS);
      const out: PointHourly[] = [];
      for (const [i, batch] of batches.entries()) {
        console.log(`${model.id} ${def.name}: batch ${i + 1}/${batches.length} (${batch.length} points)`);
        const json = await ds.batch(model, run, def.name, i, fetchWindow(def), batch);
        if (i === 0) console.log(`${model.id} ${def.name}: first location: ${describeResponse(json)}`);
        out.push(...parseBatch(json, run, model, batch.length));
      }
      return out;
    },
  };
}
