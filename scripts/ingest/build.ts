import { gzipSync } from "node:zlib";
import type { ModelId } from "../../src/lib/manifest";
import type { LayerId } from "../../src/lib/models";
import { encodeTcf, type TcfGrid, type TcfVarSpec } from "../../src/lib/tcf";
import { sampleAt, sumBuckets, validHours } from "./aggregate";
import { makeGrid } from "./grid";
import type { FetchWindow, PointHourly } from "./openmeteo";
import { formatRun } from "./runs";

export interface ChunkDef {
  /** File name stem: runs/{model}/{YYYYMMDDHH}/{name}.tcf.gz */
  name: string;
  /** Valid times are > fromHour and <= toHour (hours after run start). */
  fromHour: number;
  toHour: number;
  stepHours: number;
  gridStep: number;
}

export const CHUNKS: ChunkDef[] = [
  { name: "d01-07", fromHour: 0, toHour: 168, stepHours: 3, gridStep: 0.25 },
  { name: "d08-15", fromHour: 168, toHour: 360, stepHours: 6, gridStep: 0.5 },
];

/** Where each model's forecast ends, and so how its second chunk is cut. ECMWF and GFS run to 360 h (CHUNKS as is). */
const SECOND_CHUNK: Partial<Record<ModelId, ChunkDef>> = {
  gem: { name: "d08-10", fromHour: 168, toHour: 240, stepHours: 6, gridStep: 0.5 },
  icon: { name: "d08", fromHour: 168, toHour: 180, stepHours: 6, gridStep: 0.5 },
};

/** The chunks published for a model. The first is always d01-07 (0..168 h, 3 h, 0.25 degrees). */
export function chunksFor(model: ModelId): ChunkDef[] {
  const second = SECOND_CHUNK[model];
  return second ? [CHUNKS[0], second] : CHUNKS;
}

export const SPECS: Record<"precip" | "snow" | "frzlvl", TcfVarSpec> = {
  precip: { name: "precip", unit: "mm", scale: 0.1, offset: 0, accum: "step" },
  snow: { name: "snow", unit: "cm", scale: 0.1, offset: 0, accum: "step" },
  frzlvl: { name: "frzlvl", unit: "m", scale: 10, offset: -500 },
};

const MIN_FINITE_FRACTION = 0.95;
/** Below this finite fraction a variable is treated as "not provided by the model" and left out. */
const ABSENT_FRACTION = 0.05;
const MAX_PRECIP_PER_STEP_MM = 500;
/** Open-Meteo's snowfall to water equivalent: 0.7 cm of snow per mm of water. */
export const SNOW_CM_PER_MM = 0.7;

export interface BuiltChunk {
  def: ChunkDef;
  tcf: Uint8Array;
  gz: Buffer;
  warnings: string[];
  maxSnowCm: number;
  maxRainMm: number;
}

/** The hours to fetch for a chunk: the first bucket needs hours fromHour+1 .. fromHour+step. */
export function fetchWindow(def: ChunkDef): FetchWindow {
  return { fromHour: def.fromHour + 1, toHour: def.toHour };
}

export function chunkGrid(def: ChunkDef): TcfGrid {
  return makeGrid(def.gridStep);
}

function finiteFraction(slices: Float32Array[]): number {
  let finite = 0;
  let total = 0;
  for (const s of slices) {
    total += s.length;
    for (let i = 0; i < s.length; i++) if (Number.isFinite(s[i])) finite++;
  }
  return total === 0 ? 0 : finite / total;
}

function forEachFinite(slices: Float32Array[], fn: (v: number) => void): void {
  for (const s of slices) for (let i = 0; i < s.length; i++) if (Number.isFinite(s[i])) fn(s[i]);
}

/** Throws if the data should not be published. `coverage` < 1 relaxes the finite check for --max-points runs. */
export function validateSlices(
  slices: { precip: Float32Array[]; snow?: Float32Array[] },
  expectedSteps: number,
  coverage: number,
): void {
  for (const [name, data] of Object.entries(slices) as [string, Float32Array[]][]) {
    if (data.length !== expectedSteps) throw new Error(`${name}: ${data.length} steps, expected ${expectedSteps}`);
    const fraction = finiteFraction(data);
    if (fraction < MIN_FINITE_FRACTION * coverage) {
      throw new Error(`${name}: only ${(fraction * 100).toFixed(1)}% of cells are finite`);
    }
  }
  forEachFinite(slices.precip, (v) => {
    if (v < 0 || v > MAX_PRECIP_PER_STEP_MM) throw new Error(`precip: value ${v} outside 0..${MAX_PRECIP_PER_STEP_MM} mm per step`);
  });
  if (slices.snow) {
    forEachFinite(slices.snow, (v) => {
      if (v < 0) throw new Error(`snow: negative value ${v}`);
    });
  }
}

function emptySlices(steps: number, cells: number): Float32Array[] {
  return Array.from({ length: steps }, () => new Float32Array(cells).fill(NaN));
}

/**
 * Aggregate hourly point data to the chunk's native steps, validate, and pack to a gzipped TCF.
 * `layers` lists what the source can provide (default both). Without "snow" the chunk has no `snow` variable at all:
 * a model without native snowfall is never given an estimate.
 */
export function buildChunk(def: ChunkDef, run: Date, points: PointHourly[], layers: readonly LayerId[] = ["snow", "rain"]): BuiltChunk {
  const withSnow = layers.includes("snow");
  const grid = chunkGrid(def);
  const cells = grid.ny * grid.nx;
  const ends = validHours(def.fromHour, def.toHour, def.stepHours);
  const precip = emptySlices(ends.length, cells);
  const snow = emptySlices(ends.length, cells);
  const frzlvl = emptySlices(ends.length, cells);
  points.forEach((p, cell) => {
    const pr = sumBuckets(p.precip, ends, def.stepHours);
    const sn = withSnow ? sumBuckets(p.snow, ends, def.stepHours) : null;
    const fl = sampleAt(p.frzlvl, ends);
    for (let t = 0; t < ends.length; t++) {
      precip[t][cell] = pr[t];
      if (sn) snow[t][cell] = sn[t];
      frzlvl[t][cell] = fl[t];
    }
  });

  validateSlices(withSnow ? { precip, snow } : { precip }, ends.length, points.length / cells);

  const warnings: string[] = [];
  const vars = [{ spec: SPECS.precip, data: precip }];
  if (withSnow) vars.push({ spec: SPECS.snow, data: snow });
  const flFraction = finiteFraction(frzlvl);
  if (flFraction >= MIN_FINITE_FRACTION * (points.length / cells)) {
    vars.push({ spec: SPECS.frzlvl, data: frzlvl });
  } else if (flFraction < ABSENT_FRACTION) {
    // Neither freezing_level_height nor the pressure-level fallback gave data: publish without frzlvl.
    warnings.push(`${def.name}: no freezing level data; writing the chunk without frzlvl`);
  } else {
    throw new Error(`frzlvl: only ${(flFraction * 100).toFixed(1)}% of cells are finite`);
  }

  const tcf = encodeTcf({
    grid,
    times: ends.map((h) => formatRun(new Date(run.getTime() + h * 3_600_000))),
    vars,
  });
  const { maxSnowCm, maxRainMm } = peakValues(precip, withSnow ? snow : null);
  return { def, tcf, gz: gzipSync(tcf, { level: 9 }), warnings, maxSnowCm, maxRainMm };
}

/** Largest snowfall and rainfall in any one step and cell. Rain is precipitation minus the water equivalent of snow. */
export function peakValues(precip: Float32Array[], snow: Float32Array[] | null): { maxSnowCm: number; maxRainMm: number } {
  let maxSnowCm = 0;
  let maxRainMm = 0;
  for (let t = 0; t < precip.length; t++) {
    for (let i = 0; i < precip[t].length; i++) {
      const s = snow ? snow[t][i] : NaN;
      const p = precip[t][i];
      if (Number.isFinite(s)) maxSnowCm = Math.max(maxSnowCm, s);
      if (Number.isFinite(p)) maxRainMm = Math.max(maxRainMm, p - (Number.isFinite(s) ? s / SNOW_CM_PER_MM : 0));
    }
  }
  return { maxSnowCm, maxRainMm };
}
