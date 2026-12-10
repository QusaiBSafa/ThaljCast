import { parseTcf, type TcfFile, type TcfGrid } from "@/lib/tcf";
import { resampleMonotone } from "@/overlay/interp";
import type { Manifest, ManifestModel } from "@/lib/manifest";
import { isModelId, modelSupportsLayer, type ModelId } from "@/lib/models";
import type { Layer } from "@/overlay/palette";

export interface Step {
  /** Hours after the model run start. */
  hour: number;
  /** Valid time (end of the accumulation window), ms since epoch, after any demo shift. */
  ms: number;
  chunk: number;
  /** Index inside the chunk's time list. */
  idx: number;
  stepHours: number;
}

export interface StepFields {
  precip: Float32Array;
  /** Null for a model without a native snowfall field (its manifest layers lack "snow"); never estimated. */
  snow: Float32Array | null;
  frzlvl: Float32Array | null;
}

const SNOW_RATIO = 0.7; // cm of snow per mm of water (docs/architecture.md section 5)

async function gunzip(res: Response): Promise<Uint8Array> {
  if (!res.body) throw new Error("empty body");
  const stream = res.body.pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function parseUtc(iso: string): number {
  return Date.parse(iso); // "2026-12-07T00:00Z" and "2026-12-07T00:00:00Z" both parse
}

/**
 * Holds one model's decoded chunks and exposes every step on ONE common grid (the finest chunk's),
 * so layers, running totals and area summaries never need to care that days 8-15 are coarser.
 */
export class ModelStore {
  readonly id: ModelId;
  readonly info: ManifestModel;
  readonly runMs: number;
  /** Added to every valid time. Non-zero only for demo data, so the demo always starts today. */
  readonly shiftMs: number;
  readonly steps: Step[] = [];
  fineGrid: TcfGrid | null = null;

  private files: (TcfFile | undefined)[] = [];
  private pending: (Promise<TcfFile> | undefined)[] = [];
  private fieldCache = new Map<number, StepFields>();
  private layerCache = new Map<string, Float32Array>();
  private totalCache = new Map<string, Float32Array[]>();

  constructor(id: ModelId, info: ManifestModel, demo: boolean, nowMs: number) {
    this.id = id;
    this.info = info;
    this.runMs = parseUtc(info.run);
    this.shiftMs = demo ? Math.floor(nowMs / 86400e3) * 86400e3 - this.runMs : 0;
    info.chunks.forEach((c, chunk) => {
      let idx = 0;
      for (let h = c.fromHour + c.stepHours; h <= c.toHour; h += c.stepHours) {
        this.steps.push({ hour: h, ms: this.runMs + this.shiftMs + h * 3600e3, chunk, idx: idx++, stepHours: c.stepHours });
      }
    });
  }

  isLoaded(chunk: number): boolean {
    return !!this.files[chunk];
  }

  get allLoaded(): boolean {
    return this.info.chunks.every((_, i) => this.isLoaded(i));
  }

  load(chunk: number, baseUrl = ""): Promise<TcfFile> {
    const have = this.files[chunk];
    if (have) return Promise.resolve(have);
    let p = this.pending[chunk];
    if (!p) {
      const url = this.info.chunks[chunk].url;
      p = fetch(url.startsWith("http") ? url : baseUrl + url)
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
          return gunzip(r);
        })
        .then((bytes) => this.accept(chunk, parseTcf(bytes)))
        .catch((e) => {
          this.pending[chunk] = undefined;
          throw e;
        });
      this.pending[chunk] = p;
    }
    return p;
  }

  /** Registers a decoded chunk. Also used by tests to avoid the network. */
  accept(chunk: number, f: TcfFile): TcfFile {
    const expected = this.steps.filter((s) => s.chunk === chunk).length;
    if (f.times.length !== expected) {
      throw new Error(`chunk ${chunk}: ${f.times.length} steps, manifest says ${expected}`);
    }
    this.files[chunk] = f;
    if (chunk === 0 || !this.fineGrid) this.fineGrid = this.files[0]?.header.grid ?? f.header.grid;
    return f;
  }

  /** Fields for one step, resampled to the fine grid. Null until the chunk (and chunk 0) are loaded. */
  fields(stepIdx: number): StepFields | null {
    const hit = this.fieldCache.get(stepIdx);
    if (hit) return hit;
    const step = this.steps[stepIdx];
    if (!step) return null;
    const file = this.files[step.chunk];
    const base = this.files[0];
    if (!file || !base) return null;
    const fine = base.header.grid;
    const get = (name: string): Float32Array | null => {
      if (!file.hasVar(name)) return null;
      const src = file.get(name, step.idx);
      if (file === base) return src;
      // Coarser chunk (days 8-15 at 0.5 degrees): monotone cubic onto the fine grid. Bilinear left
      // diamond-shaped artefacts at the coarse cell size once drawn; this keeps values in range.
      const cg = file.header.grid;
      const xs = new Float64Array(fine.nx);
      const ys = new Float64Array(fine.ny);
      for (let x = 0; x < fine.nx; x++) xs[x] = (fine.lon0 + fine.dlon * x - cg.lon0) / cg.dlon;
      for (let y = 0; y < fine.ny; y++) ys[y] = (fine.lat0 + fine.dlat * y - cg.lat0) / cg.dlat;
      return resampleMonotone(src, cg.nx, cg.ny, xs, ys, name === "frzlvl" ? NaN : 0);
    };
    const precip = get("precip");
    const snow = this.supports("snow") ? get("snow") : null;
    if (!precip || (!snow && this.supports("snow"))) return null;
    const f: StepFields = { precip, snow, frzlvl: get("frzlvl") };
    this.fieldCache.set(stepIdx, f);
    return f;
  }

  /** Whether this model can draw a layer (manifest `layers`; absent = both). */
  supports(layer: Layer): boolean {
    return modelSupportsLayer(this.info, layer);
  }

  /**
   * The amount that fell in one step, for the chosen layer. Rain is whatever precipitation is not snow; for a model
   * with no snowfall field that is all precipitation. Null when the model does not support the layer.
   */
  layerValues(stepIdx: number, layer: Layer): Float32Array | null {
    if (!this.supports(layer)) return null;
    const key = `${layer}:${stepIdx}`;
    const hit = this.layerCache.get(key);
    if (hit) return hit;
    const f = this.fields(stepIdx);
    if (!f) return null;
    let v: Float32Array;
    if (layer === "snow") v = f.snow as Float32Array;
    else if (!f.snow) v = f.precip;
    else {
      const snow = f.snow;
      v = new Float32Array(f.precip.length);
      for (let i = 0; i < v.length; i++) v[i] = Math.max(0, f.precip[i] - snow[i] / SNOW_RATIO);
    }
    this.layerCache.set(key, v);
    return v;
  }

  /** Running total from `startIdx` to `stepIdx` inclusive. Null if any needed chunk is missing. */
  total(stepIdx: number, layer: Layer, startIdx: number): Float32Array | null {
    const key = `${layer}:${startIdx}`;
    let acc = this.totalCache.get(key);
    if (!acc) {
      acc = [];
      this.totalCache.set(key, acc);
    }
    if (stepIdx < startIdx) return new Float32Array(this.fineGrid ? this.fineGrid.nx * this.fineGrid.ny : 0);
    while (acc.length <= stepIdx - startIdx) {
      const k = startIdx + acc.length;
      const v = this.layerValues(k, layer);
      if (!v) return null;
      const next = new Float32Array(v.length);
      const prev = acc[acc.length - 1];
      for (let i = 0; i < v.length; i++) next[i] = (prev ? prev[i] : 0) + (Number.isFinite(v[i]) ? v[i] : 0);
      acc.push(next);
    }
    return acc[stepIdx - startIdx];
  }

  /** Index of the step closest to a time. */
  nearestStep(ms: number): number {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < this.steps.length; i++) {
      const d = Math.abs(this.steps[i].ms - ms);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  /** First step strictly after `ms` (the start of "total from now"). */
  firstStepAfter(ms: number): number {
    const i = this.steps.findIndex((s) => s.ms > ms);
    return i < 0 ? this.steps.length - 1 : i;
  }

  maxOf(stepIdx: number, layer: Layer): number {
    const v = this.layerValues(stepIdx, layer);
    if (!v) return 0;
    let m = 0;
    for (let i = 0; i < v.length; i++) if (v[i] > m) m = v[i];
    return m;
  }
}

export function buildStores(manifest: Manifest, nowMs: number): Partial<Record<ModelId, ModelStore>> {
  const out: Partial<Record<ModelId, ModelStore>> = {};
  for (const id of Object.keys(manifest.models)) {
    if (!isModelId(id)) continue; // a model this build does not know is ignored
    const m = manifest.models[id];
    if (m && m.chunks.length) out[id] = new ModelStore(id, m, !!manifest.demo, nowMs);
  }
  return out;
}
