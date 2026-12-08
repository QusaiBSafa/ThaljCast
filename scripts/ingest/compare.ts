/**
 * Compare two published runs (typically production vs. the GRIB preview) at the validation points of
 * docs/direct-pipeline-plan.md section 6.2 and print markdown tables. B minus A everywhere.
 *
 *   npm run compare -- --a <manifest> --b <manifest> [--model ecmwf|gfs]... [--run YYYYMMDDHH] [--json out.json]
 *
 * A "manifest" is an https URL of latest.json, a local latest.json file, or a directory that contains
 * manifest/latest.json (a --dry-run output directory). Chunk URLs are resolved against it.
 * Exit code: 0 compared, 1 the headers (grid, times, variables, chunk layout) differ, 2 unusable input.
 * The acceptance thresholds are the plan's PROPOSED ones and are only reported, they do not change the exit code.
 */
import { readFile, stat } from "node:fs/promises";
import { dirname, join, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { CITIES } from "../../src/lib/cities";
import { sampleBilinear } from "../../src/lib/grid";
import { isManifest, type Manifest, type ManifestChunk, type ManifestModel, type ModelId } from "../../src/lib/manifest";
import { parseTcf, type TcfFile } from "../../src/lib/tcf";
import { parseRun, runKey, urlForRun } from "./runs";

// --------------------------------------------------------------------------- places

export interface Place {
  name: string;
  lat: number;
  lon: number;
}

/** The fixed validation points of plan section 6.2. */
export const FIXED_PLACES: Place[] = [
  { name: "Hebron", lat: 31.53, lon: 35.1 },
  { name: "Jerusalem", lat: 31.78, lon: 35.23 },
  { name: "Ramallah", lat: 31.9, lon: 35.2 },
  { name: "Bethlehem", lat: 31.7, lon: 35.2 },
  { name: "Nablus", lat: 32.22, lon: 35.26 },
  { name: "Gaza", lat: 31.5, lon: 34.47 },
  { name: "Amman", lat: 31.95, lon: 35.93 },
  { name: "Irbid", lat: 32.55, lon: 35.85 },
  { name: "Karak", lat: 31.18, lon: 35.7 },
  { name: "Tafila", lat: 30.84, lon: 35.6 },
  { name: "Ras an-Naqab", lat: 30.0, lon: 35.49 },
  { name: "Wadi Musa", lat: 30.32, lon: 35.48 },
  { name: "Aqaba", lat: 29.53, lon: 35.01 },
  { name: "Beirut", lat: 33.89, lon: 35.5 },
  { name: "Faraya/Mzaar", lat: 34.01, lon: 35.85 },
  { name: "Cedars", lat: 34.25, lon: 36.05 },
  { name: "Mount Hermon", lat: 33.42, lon: 35.86 },
  { name: "Safed", lat: 32.96, lon: 35.5 },
  { name: "Damascus", lat: 33.51, lon: 36.29 },
  { name: "Homs", lat: 34.73, lon: 36.72 },
  { name: "Aleppo", lat: 36.2, lon: 37.16 },
  { name: "Dead Sea", lat: 31.5, lon: 35.5 },
];

/** Fixed places plus every town of src/lib/cities.ts that is not already within 0.05 degrees of one. */
export function allPlaces(): Place[] {
  const out = [...FIXED_PLACES];
  for (const c of CITIES) {
    if (!out.some((p) => Math.abs(p.lat - c.lat) < 0.05 && Math.abs(p.lon - c.lon) < 0.05)) out.push({ name: c.name.en, lat: c.lat, lon: c.lon });
  }
  return out;
}

// --------------------------------------------------------------------------- loading

export interface Side {
  spec: string;
  manifest: Manifest;
  readChunk(url: string): Promise<Uint8Array>;
}

export interface LoadDeps {
  fetch: typeof fetch;
}

async function exists(path: string): Promise<"file" | "dir" | null> {
  try {
    return (await stat(path)).isDirectory() ? "dir" : "file";
  } catch {
    return null;
  }
}

/** Loads a manifest from an https URL, a latest.json file or a directory containing manifest/latest.json. */
export async function loadSide(spec: string, deps: LoadDeps = { fetch }): Promise<Side> {
  if (/^https?:\/\//.test(spec)) {
    const res = await deps.fetch(spec, { cache: "no-store" });
    if (!res.ok) throw new Error(`${spec}: HTTP ${res.status}`);
    const json: unknown = await res.json();
    if (!isManifest(json)) throw new Error(`${spec}: not a manifest`);
    return {
      spec,
      manifest: json,
      async readChunk(url) {
        const target = new URL(url, spec).href;
        const r = await deps.fetch(target);
        if (!r.ok) throw new Error(`${target}: HTTP ${r.status}`);
        return new Uint8Array(await r.arrayBuffer());
      },
    };
  }
  const kind = await exists(spec);
  if (!kind) throw new Error(`${spec}: no such file or directory`);
  const file = kind === "dir" ? join(spec, "manifest", "latest.json") : spec;
  const json: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!isManifest(json)) throw new Error(`${file}: not a manifest`);
  // chunk URLs are relative to the folder that holds "manifest/"
  const base = basename(dirname(file)) === "manifest" ? dirname(dirname(file)) : dirname(file);
  return {
    spec,
    manifest: json,
    async readChunk(url) {
      if (/^https?:\/\//.test(url)) throw new Error(`${spec}: chunk URL ${url} is absolute; pass the manifest URL instead of a local file`);
      return new Uint8Array(await readFile(join(base, url)));
    },
  };
}

export interface RunData {
  model: ModelId;
  entry: ManifestModel;
  /** The run actually loaded (ISO as in the manifest). */
  run: string;
  chunks: { meta: ManifestChunk; file: TcfFile }[];
}

/** Chunk files of a model's current run, or of `wantRun` (YYYYMMDDHH) if it is the current or a previous run. */
export async function loadRun(side: Side, model: ModelId, wantRun?: string): Promise<RunData> {
  const entry = side.manifest.models[model];
  if (!entry) throw new Error(`${side.spec}: no model ${model} in the manifest`);
  let run = entry.run;
  let chunks = entry.chunks;
  if (wantRun && runKey(parseRun(entry.run)) !== wantRun) {
    const prev = (entry.previousRuns ?? []).find((r) => runKey(parseRun(r)) === wantRun);
    if (!prev) throw new Error(`${side.spec}: run ${wantRun} is neither the current run (${entry.run}) nor a listed previous run`);
    run = prev;
    chunks = entry.chunks.map((c) => ({ ...c, url: urlForRun(c.url, parseRun(entry.run), parseRun(prev)) }));
  }
  const out: RunData["chunks"] = [];
  for (const meta of chunks) out.push({ meta, file: parseTcf(gunzipSync(await side.readChunk(meta.url))) });
  return { model, entry, run, chunks: out };
}

// --------------------------------------------------------------------------- statistics

export interface DiffStats {
  /** Cell-steps finite on both sides. */
  n: number;
  onlyA: number;
  onlyB: number;
  bias: number;
  mae: number;
  maxAbs: number;
  p99Abs: number;
  /** Fraction of the n cell-steps with |diff| <= tol. */
  withinTol: number;
  tol: number;
}

export function percentile(sorted: Float64Array, p: number): number {
  if (sorted.length === 0) return NaN;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i];
}

/** Statistics of b - a over all slices (one array per step), counting only cells finite on both sides. */
export function diffStats(a: Float32Array[], b: Float32Array[], tol: number): DiffStats {
  if (a.length !== b.length) throw new Error(`step counts differ: ${a.length} vs ${b.length}`);
  const diffs: number[] = [];
  let onlyA = 0;
  let onlyB = 0;
  for (let t = 0; t < a.length; t++) {
    for (let i = 0; i < a[t].length; i++) {
      const x = a[t][i];
      const y = b[t][i];
      const fx = Number.isFinite(x);
      const fy = Number.isFinite(y);
      if (fx && fy) diffs.push(y - x);
      else if (fx) onlyA++;
      else if (fy) onlyB++;
    }
  }
  const abs = Float64Array.from(diffs, Math.abs).sort();
  const n = diffs.length;
  const sum = diffs.reduce((s, d) => s + d, 0);
  const absSum = abs.reduce((s, d) => s + d, 0);
  let within = 0;
  for (const d of abs) if (d <= tol + 1e-9) within++;
  return {
    n,
    onlyA,
    onlyB,
    bias: n ? sum / n : NaN,
    mae: n ? absSum / n : NaN,
    maxAbs: n ? abs[n - 1] : NaN,
    p99Abs: percentile(abs, 0.99),
    withinTol: n ? within / n : NaN,
    tol,
  };
}

/** Pearson correlation over cell-steps finite on both sides where either value exceeds `min`. */
export function pearson(a: Float32Array[], b: Float32Array[], min: number): { r: number; n: number } {
  let n = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let t = 0; t < a.length; t++) {
    for (let i = 0; i < a[t].length; i++) {
      const x = a[t][i];
      const y = b[t][i];
      if (!Number.isFinite(x) || !Number.isFinite(y) || (x <= min && y <= min)) continue;
      n++;
      sx += x;
      sy += y;
      sxx += x * x;
      syy += y * y;
      sxy += x * y;
    }
  }
  const den = Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
  return { r: n > 1 && den > 0 ? (n * sxy - sx * sy) / den : NaN, n };
}

/** Sum over cells finite on both sides. */
export function pairedSums(a: Float32Array, b: Float32Array): { a: number; b: number } {
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < a.length; i++) {
    if (Number.isFinite(a[i]) && Number.isFinite(b[i])) {
      sa += a[i];
      sb += b[i];
    }
  }
  return { a: sa, b: sb };
}

/** Intersection over union of two cell sets; NaN if both are empty. */
export function overlap(a: boolean[], b: boolean[]): { iou: number; a: number; b: number } {
  let inter = 0;
  let union = 0;
  let ca = 0;
  let cb = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i]) ca++;
    if (b[i]) cb++;
    if (a[i] && b[i]) inter++;
    if (a[i] || b[i]) union++;
  }
  return { iou: union ? inter / union : NaN, a: ca, b: cb };
}

// --------------------------------------------------------------------------- comparison

export const SNOW_AREA_CM = 0.5;
const VARS = ["precip", "snow", "frzlvl"] as const;
const TOL: Record<(typeof VARS)[number], number> = { precip: 0.2, snow: 0.2, frzlvl: 50 };

export interface HeaderReport {
  differences: string[];
}

export function compareHeaders(a: RunData, b: RunData): HeaderReport {
  const d: string[] = [];
  if (a.run !== b.run) d.push(`run differs: A ${a.run}, B ${b.run}`);
  if (a.chunks.length !== b.chunks.length) {
    d.push(`chunk count differs: A ${a.chunks.length}, B ${b.chunks.length}`);
    return { differences: d };
  }
  a.chunks.forEach((ca, i) => {
    const cb = b.chunks[i];
    const name = `chunk ${i + 1} (${ca.meta.fromHour}-${ca.meta.toHour} h)`;
    for (const k of ["fromHour", "toHour", "stepHours", "grid"] as const) {
      if (ca.meta[k] !== cb.meta[k]) d.push(`${name}: manifest ${k} differs: A ${ca.meta[k]}, B ${cb.meta[k]}`);
    }
    const ga = ca.file.header.grid;
    const gb = cb.file.header.grid;
    for (const k of ["lat0", "lon0", "dlat", "dlon", "ny", "nx"] as const) {
      if (Math.abs(ga[k] - gb[k]) > 1e-9) d.push(`${name}: grid ${k} differs: A ${ga[k]}, B ${gb[k]}`);
    }
    const ta = ca.file.times;
    const tb = cb.file.times;
    if (ta.length !== tb.length) d.push(`${name}: ${ta.length} times in A, ${tb.length} in B`);
    else {
      const i0 = ta.findIndex((t, k) => t !== tb[k]);
      if (i0 >= 0) d.push(`${name}: valid times differ from index ${i0}: A ${ta[i0]}, B ${tb[i0]}`);
    }
    const describe = (f: TcfFile) => f.header.vars.map((v) => `${v.name}[${v.unit}${v.accum ? ",step" : ""}]`).join(" ");
    if (describe(ca.file) !== describe(cb.file)) d.push(`${name}: variables differ: A ${describe(ca.file)}; B ${describe(cb.file)}`);
  });
  return { differences: d };
}

export interface CellStatsRow {
  chunk: string;
  variable: string;
  stats: DiffStats;
}
export interface DayRow {
  chunk: string;
  day: string;
  precipA: number;
  precipB: number;
  snowA: number;
  snowB: number;
}
export interface StepTotal {
  iso: string;
  precipA: number;
  precipB: number;
}
export interface OverlapRow {
  chunk: string;
  day: string;
  iou: number;
  cellsA: number;
  cellsB: number;
}
export interface PlaceRow {
  place: Place;
  /** Totals over 0-168 h and over all steps (15 days). */
  precip7: [number, number];
  snow7: [number, number];
  precip15: [number, number];
  snow15: [number, number];
  /** Mean |B-A| freezing level over the first chunk, m. */
  frzMeanAbs: number;
}
export interface Acceptance {
  rule: string;
  value: string;
  pass: boolean | null;
}

export interface Comparison {
  model: ModelId;
  a: RunData;
  b: RunData;
  headers: HeaderReport;
  cellStats: CellStatsRow[];
  steps: StepTotal[];
  days: DayRow[];
  overlaps: OverlapRow[];
  places: PlaceRow[];
  correlation: { r: number; n: number };
  frzMedianAbs: number;
  acceptance: Acceptance[];
}

function dayOf(iso: string): string {
  return new Date(Date.parse(iso) - 1).toISOString().slice(0, 10);
}

const slices = (f: TcfFile, v: string): Float32Array[] => f.times.map((_, t) => f.get(v, t));

function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((p, q) => p - q);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/** Compare two loaded runs of the same model. Pure: no I/O. Throws only if the data cannot be compared at all. */
export function compareRuns(a: RunData, b: RunData, places: Place[] = allPlaces()): Comparison {
  const headers = compareHeaders(a, b);
  const cmp: Comparison = {
    model: a.model, a, b, headers, cellStats: [], steps: [], days: [], overlaps: [], places: [],
    correlation: { r: NaN, n: 0 }, frzMedianAbs: NaN, acceptance: [],
  };
  if (headers.differences.length > 0) return cmp; // nothing meaningful to compare cell by cell

  const precipA: Float32Array[] = [];
  const precipB: Float32Array[] = [];
  const frzAbs: number[] = [];
  a.chunks.forEach((ca, ci) => {
    const cb = b.chunks[ci];
    const chunk = `${ca.meta.fromHour}-${ca.meta.toHour} h`;
    for (const v of VARS) {
      if (!ca.file.hasVar(v) || !cb.file.hasVar(v)) continue;
      const sa = slices(ca.file, v);
      const sb = slices(cb.file, v);
      cmp.cellStats.push({ chunk, variable: v, stats: diffStats(sa, sb, TOL[v]) });
      if (v === "precip") {
        precipA.push(...sa);
        precipB.push(...sb);
      }
      if (v === "frzlvl") {
        sa.forEach((x, t) => {
          for (let i = 0; i < x.length; i++) if (Number.isFinite(x[i]) && Number.isFinite(sb[t][i])) frzAbs.push(Math.abs(sb[t][i] - x[i]));
        });
      }
    }
    // domain totals per step, grouped by UTC day of the step's window; snow overlap per day
    const byDay = new Map<string, DayRow>();
    const snowA = ca.file.hasVar("snow") ? slices(ca.file, "snow") : [];
    const snowB = cb.file.hasVar("snow") ? slices(cb.file, "snow") : [];
    const dayCells = new Map<string, { a: boolean[]; b: boolean[] }>();
    const nCells = ca.file.header.grid.ny * ca.file.header.grid.nx;
    ca.file.times.forEach((iso, t) => {
      const p = pairedSums(ca.file.get("precip", t), cb.file.get("precip", t));
      cmp.steps.push({ iso, precipA: p.a, precipB: p.b });
      const day = dayOf(iso);
      const row = byDay.get(day) ?? { chunk, day, precipA: 0, precipB: 0, snowA: 0, snowB: 0 };
      row.precipA += p.a;
      row.precipB += p.b;
      if (snowA.length) {
        const s = pairedSums(snowA[t], snowB[t]);
        row.snowA += s.a;
        row.snowB += s.b;
        const cells = dayCells.get(day) ?? { a: new Array<boolean>(nCells).fill(false), b: new Array<boolean>(nCells).fill(false) };
        for (let i = 0; i < nCells; i++) {
          if (snowA[t][i] >= SNOW_AREA_CM) cells.a[i] = true;
          if (snowB[t][i] >= SNOW_AREA_CM) cells.b[i] = true;
        }
        dayCells.set(day, cells);
      }
      byDay.set(day, row);
    });
    cmp.days.push(...byDay.values());
    for (const [day, c] of dayCells) {
      const o = overlap(c.a, c.b);
      cmp.overlaps.push({ chunk, day, iou: o.iou, cellsA: o.a, cellsB: o.b });
    }
  });

  cmp.correlation = pearson(precipA, precipB, 0.5);
  cmp.frzMedianAbs = median(frzAbs);

  for (const place of places) {
    const tot = { p7: [0, 0], s7: [0, 0], p15: [0, 0], s15: [0, 0] };
    let frzSum = 0;
    let frzN = 0;
    a.chunks.forEach((ca, ci) => {
      const cb = b.chunks[ci];
      const ga = ca.file.header.grid;
      ca.file.times.forEach((_, t) => {
        for (const [v, k7, k15] of [["precip", "p7", "p15"], ["snow", "s7", "s15"]] as const) {
          if (!ca.file.hasVar(v)) continue;
          const x = sampleBilinear(ca.file.get(v, t), ga, place.lon, place.lat);
          const y = sampleBilinear(cb.file.get(v, t), ga, place.lon, place.lat);
          if (ci === 0) {
            tot[k7][0] += x;
            tot[k7][1] += y;
          }
          tot[k15][0] += x;
          tot[k15][1] += y;
        }
        if (ci === 0 && ca.file.hasVar("frzlvl") && cb.file.hasVar("frzlvl")) {
          const x = sampleBilinear(ca.file.get("frzlvl", t), ga, place.lon, place.lat);
          const y = sampleBilinear(cb.file.get("frzlvl", t), ga, place.lon, place.lat);
          if (Number.isFinite(x) && Number.isFinite(y)) {
            frzSum += Math.abs(y - x);
            frzN++;
          }
        }
      });
    });
    cmp.places.push({ place, precip7: tot.p7 as [number, number], snow7: tot.s7 as [number, number], precip15: tot.p15 as [number, number], snow15: tot.s15 as [number, number], frzMeanAbs: frzN ? frzSum / frzN : NaN });
  }

  cmp.acceptance = acceptance(cmp);
  return cmp;
}

const relPct = (a: number, b: number): number => (a === 0 ? (b === 0 ? 0 : Infinity) : ((b - a) / Math.abs(a)) * 100);

/** The plan's PROPOSED acceptance rules (section 6.2, item 3), evaluated for the model. */
export function acceptance(c: Comparison): Acceptance[] {
  const rows: Acceptance[] = [];
  const merged = (v: string): { within: number; n: number } => {
    const rs = c.cellStats.filter((r) => r.variable === v).map((r) => r.stats);
    const n = rs.reduce((s, x) => s + x.n, 0);
    return { within: n ? rs.reduce((s, x) => s + x.withinTol * x.n, 0) / n : NaN, n };
  };
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
  if (c.model === "ecmwf") {
    for (const [v, tol, unit] of [["precip", 0.2, "mm"], ["snow", 0.2, "cm"], ["frzlvl", 50, "m"]] as const) {
      const m = merged(v);
      rows.push({ rule: `ECMWF: 99% of cell-steps |Δ${v}| ≤ ${tol} ${unit}`, value: Number.isNaN(m.within) ? "no data" : pct(m.within), pass: Number.isNaN(m.within) ? null : m.within >= 0.99 });
    }
    let worst = 0;
    let at = "";
    for (const s of c.steps) {
      if (Math.max(s.precipA, s.precipB) < 1) continue; // relative error is meaningless on near-zero totals
      const e = Math.abs(relPct(s.precipA, s.precipB));
      if (e > worst) [worst, at] = [e, s.iso];
    }
    rows.push({ rule: "ECMWF: domain precipitation total per step within 2% (steps with ≥ 1 mm)", value: at ? `worst ${worst.toFixed(2)}% at ${at}` : "no wet steps", pass: worst <= 2 });
  } else {
    let worst = 0;
    let at = "";
    for (const d of c.days) {
      if (Math.max(d.precipA, d.precipB) < 1) continue;
      const e = Math.abs(relPct(d.precipA, d.precipB));
      if (e > worst) [worst, at] = [e, `${d.day} (${d.chunk})`];
    }
    rows.push({ rule: "GFS: domain precipitation total per day within 10% (days with ≥ 1 mm)", value: at ? `worst ${worst.toFixed(1)}% on ${at}` : "no wet days", pass: worst <= 10 });
    rows.push({ rule: "GFS: Pearson r ≥ 0.8 for precipitation over cell-steps where either side > 0.5 mm", value: `r = ${c.correlation.r.toFixed(3)} (n = ${c.correlation.n})`, pass: Number.isNaN(c.correlation.r) ? null : c.correlation.r >= 0.8 });
    rows.push({ rule: "GFS: median |Δ freezing level| ≤ 50 m", value: `${c.frzMedianAbs.toFixed(1)} m`, pass: Number.isNaN(c.frzMedianAbs) ? null : c.frzMedianAbs <= 50 });
    const snowDays = c.overlaps.filter((o) => o.cellsA > 0 || o.cellsB > 0);
    const worst80 = snowDays.reduce((m, o) => Math.min(m, o.iou), 1);
    rows.push({ rule: `GFS: daily "snow ≥ ${SNOW_AREA_CM} cm" area overlap ≥ 80% on days where either side has snow`, value: snowDays.length ? `lowest ${(worst80 * 100).toFixed(0)}% over ${snowDays.length} days` : "no snow days", pass: snowDays.length ? worst80 >= 0.8 : null });
  }
  return rows;
}

// --------------------------------------------------------------------------- markdown

const num = (x: number, d = 2): string => (Number.isFinite(x) ? x.toFixed(d) : "–");
const sign = (x: number, d = 2): string => (Number.isFinite(x) ? `${x >= 0 ? "+" : ""}${x.toFixed(d)}` : "–");
const pctDiff = (a: number, b: number): string => (Number.isFinite(a) && Number.isFinite(b) && a !== 0 ? `${sign(relPct(a, b), 1)}%` : "–");

export function renderMarkdown(cmps: Comparison[], specs: { a: string; b: string }): string {
  const out: string[] = [];
  out.push("# ThaljCast run comparison (B − A)", "", `A: \`${specs.a}\``, `B: \`${specs.b}\``, "");
  for (const c of cmps) {
    const { a, b } = c;
    out.push(`## ${c.model.toUpperCase()}`, "");
    out.push("| | run | available | source | label |", "|---|---|---|---|---|");
    for (const [k, r] of [["A", a], ["B", b]] as const) out.push(`| ${k} | ${r.run} | ${r.entry.availableAt} | ${r.entry.source} | ${r.entry.label} |`);
    out.push("");
    if (c.headers.differences.length > 0) {
      out.push("**Headers differ, not compared further:**", "", ...c.headers.differences.map((d) => `- ${d}`), "");
      continue;
    }
    out.push("Headers identical (grid, valid times, variables, chunk layout).", "");

    out.push("### Cell-by-cell differences (B − A)", "", "| chunk | variable | cell-steps | only A | only B | bias | MAE | p99 \\|Δ\\| | max \\|Δ\\| | within tol |", "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const r of c.cellStats) {
      const s = r.stats;
      out.push(`| ${r.chunk} | ${r.variable} | ${s.n} | ${s.onlyA} | ${s.onlyB} | ${sign(s.bias, 3)} | ${num(s.mae, 3)} | ${num(s.p99Abs, 2)} | ${num(s.maxAbs, 2)} | ${num(s.withinTol * 100, 1)}% (≤ ${s.tol}) |`);
    }
    out.push("");

    out.push("### Domain totals per day (sum over all cells, UTC day of the step window)", "", "| chunk | day | precip A (mm·cells) | precip B | Δ | snow A (cm·cells) | snow B | Δ |", "|---|---|---:|---:|---:|---:|---:|---:|");
    for (const d of c.days) out.push(`| ${d.chunk} | ${d.day} | ${num(d.precipA, 0)} | ${num(d.precipB, 0)} | ${pctDiff(d.precipA, d.precipB)} | ${num(d.snowA, 0)} | ${num(d.snowB, 0)} | ${pctDiff(d.snowA, d.snowB)} |`);
    out.push("");

    out.push(`### Area with snow ≥ ${SNOW_AREA_CM} cm in any step, per day (overlap = intersection / union of the two cell sets)`, "", "| chunk | day | cells A | cells B | overlap |", "|---|---|---:|---:|---:|");
    for (const o of c.overlaps) out.push(`| ${o.chunk} | ${o.day} | ${o.cellsA} | ${o.cellsB} | ${Number.isFinite(o.iou) ? `${(o.iou * 100).toFixed(0)}%` : "no snow"} |`);
    out.push("");

    out.push("### Points (bilinear, like the town pages)", "", "| place | lat | lon | precip 0–7 d A / B (mm) | Δ | snow 0–7 d A / B (cm) | Δ | precip 15 d A / B | snow 15 d A / B | mean \\|Δ frzlvl\\| 0–7 d (m) |", "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const p of c.places) {
      out.push(`| ${p.place.name} | ${p.place.lat} | ${p.place.lon} | ${num(p.precip7[0], 1)} / ${num(p.precip7[1], 1)} | ${pctDiff(...p.precip7)} | ${num(p.snow7[0], 1)} / ${num(p.snow7[1], 1)} | ${sign(p.snow7[1] - p.snow7[0], 1)} cm | ${num(p.precip15[0], 1)} / ${num(p.precip15[1], 1)} | ${num(p.snow15[0], 1)} / ${num(p.snow15[1], 1)} | ${num(p.frzMeanAbs, 0)} |`);
    }
    out.push("");

    out.push("### Acceptance (the plan's PROPOSED thresholds, to be tuned after the first comparisons)", "", "| rule | result | |", "|---|---|---|");
    for (const r of c.acceptance) out.push(`| ${r.rule} | ${r.value} | ${r.pass === null ? "n/a" : r.pass ? "PASS" : "FAIL"} |`);
    out.push("");
  }
  return out.join("\n");
}

// --------------------------------------------------------------------------- CLI

const USAGE = "usage: npm run compare -- --a <manifest URL | latest.json | dir> --b <manifest URL | latest.json | dir> [--model ecmwf|gfs]... [--run YYYYMMDDHH] [--json <file>]";

export interface CompareArgs {
  a: string;
  b: string;
  models: ModelId[];
  run?: string;
  json?: string;
}

export function parseCompareArgs(argv: string[]): CompareArgs {
  const args: Partial<CompareArgs> = {};
  const models: ModelId[] = [];
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value\n${USAGE}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--a") args.a = value(i++, flag);
    else if (flag === "--b") args.b = value(i++, flag);
    else if (flag === "--json") args.json = value(i++, flag);
    else if (flag === "--run") {
      const r = value(i++, flag);
      if (!/^\d{10}$/.test(r)) throw new Error(`--run must be YYYYMMDDHH\n${USAGE}`);
      args.run = r;
    } else if (flag === "--model") {
      const m = value(i++, flag);
      if (m !== "ecmwf" && m !== "gfs") throw new Error(`unknown model "${m}"\n${USAGE}`);
      models.push(m);
    } else throw new Error(`unknown argument "${flag}"\n${USAGE}`);
  }
  if (!args.a || !args.b) throw new Error(`--a and --b are required\n${USAGE}`);
  return { a: args.a, b: args.b, models: models.length ? models : ["ecmwf", "gfs"], run: args.run, json: args.json };
}

/** Runs the comparison; returns the markdown and the process exit code (0 or 1). Models missing on either side are skipped with a note. */
export async function runCompare(args: CompareArgs, deps: LoadDeps = { fetch }): Promise<{ markdown: string; json: unknown; code: number }> {
  const [sa, sb] = await Promise.all([loadSide(args.a, deps), loadSide(args.b, deps)]);
  const cmps: Comparison[] = [];
  const notes: string[] = [];
  for (const model of args.models) {
    if (!sa.manifest.models[model] || !sb.manifest.models[model]) {
      notes.push(`${model}: not in both manifests, skipped`);
      continue;
    }
    cmps.push(compareRuns(await loadRun(sa, model, args.run), await loadRun(sb, model, args.run)));
  }
  if (cmps.length === 0) throw new Error(`nothing to compare: ${notes.join("; ") || "no models selected"}`);
  const markdown = renderMarkdown(cmps, { a: args.a, b: args.b }) + (notes.length ? `\n${notes.map((n) => `- ${n}`).join("\n")}\n` : "");
  const json = cmps.map((c) => ({ model: c.model, runA: c.a.run, runB: c.b.run, headerDifferences: c.headers.differences, cellStats: c.cellStats, steps: c.steps, days: c.days, overlaps: c.overlaps, places: c.places, correlation: c.correlation, frzMedianAbs: c.frzMedianAbs, acceptance: c.acceptance }));
  return { markdown, json, code: cmps.some((c) => c.headers.differences.length > 0) ? 1 : 0 };
}

async function main(): Promise<number> {
  let args: CompareArgs;
  try {
    args = parseCompareArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return 2;
  }
  try {
    const { markdown, json, code } = await runCompare(args);
    console.log(markdown);
    if (args.json) {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(args.json, JSON.stringify(json, (_k, v: unknown) => (typeof v === "number" && !Number.isFinite(v) ? null : v), 1));
    }
    return code;
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then((code) => {
    process.exitCode = code;
  });
}
