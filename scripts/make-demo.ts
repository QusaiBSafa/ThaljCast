/**
 * Builds the SYNTHETIC demo dataset in public/demo/. It is not a forecast: three
 * made-up storm systems crossing the Levant, shaped by a crude hand-made terrain.
 * The app shows it (with a prominent banner) until real data is published.
 *
 *   npm run make-demo
 */
import { gzipSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeTcf, type TcfGrid, type TcfVarSpec } from "../src/lib/tcf";
import type { Manifest, ManifestChunk, ManifestModel, ModelId } from "../src/lib/manifest";

const OUT = join(process.cwd(), "public", "demo");
const RUN = Date.UTC(2026, 11, 7, 0, 0); // 2026-12-07T00:00Z; the app shifts demo times to "today"
const DOMAIN = { lat: [27.5, 37.0] as [number, number], lon: [32.5, 40.0] as [number, number] };

const SPECS: Record<"precip" | "snow" | "frzlvl", TcfVarSpec> = {
  precip: { name: "precip", unit: "mm", scale: 0.1, offset: 0, accum: "step" },
  snow: { name: "snow", unit: "cm", scale: 0.1, offset: 0, accum: "step" },
  frzlvl: { name: "frzlvl", unit: "m", scale: 10, offset: -500 },
};

/** Rough mountain heights: [lat, lon, peak height m, radius deg]. Enough for a believable demo. */
const MOUNTAINS: [number, number, number, number][] = [
  [33.4, 35.85, 2700, 0.35], // Mount Hermon
  [34.1, 36.0, 2400, 0.5], // Mount Lebanon / Anti-Lebanon
  [31.5, 35.1, 950, 0.35], // Hebron and Judean hills
  [32.2, 35.3, 800, 0.4], // Samaria
  [31.1, 35.7, 1200, 0.45], // Jordanian highlands (Karak, Shoubak)
  [30.3, 35.4, 1400, 0.3], // Petra / Ras an-Naqab
  [28.55, 33.95, 2500, 0.35], // St Catherine (Sinai)
  [35.3, 36.2, 1300, 0.4], // Alawite mountains
  [34.9, 32.9, 1900, 0.3], // Troodos
  [32.75, 36.7, 1500, 0.3], // Jabal al-Arab (Druze mountain)
];

function terrain(lat: number, lon: number, widen = 1): number {
  let z = 0;
  for (const [la, lo, h, r] of MOUNTAINS) {
    const d2 = ((lat - la) ** 2 + (lon - lo) ** 2) / (r * widen) ** 2;
    z = Math.max(z, h * Math.exp(-d2));
  }
  return z;
}

/** Freezing level (m) over time (hours after run), piecewise linear. Colder during the storms. */
const FRZ: [number, number][] = [
  [0, 2300], [36, 1900], [54, 1000], [78, 1500], [100, 2400], [144, 2600], [168, 2300], [196, 1500],
  [224, 1900], [262, 1100], [282, 700], [312, 1300], [360, 1900],
];
function freezingLevel(h: number, lat: number): number {
  let i = 0;
  while (i < FRZ.length - 2 && h > FRZ[i + 1][0]) i++;
  const [h0, v0] = FRZ[i];
  const [h1, v1] = FRZ[i + 1];
  const t = Math.min(1, Math.max(0, (h - h0) / (h1 - h0)));
  return v0 + (v1 - v0) * t + (37 - lat) * 110; // warmer towards the south
}

interface Storm {
  startH: number; // hour of arrival at the western edge
  speed: number; // deg lon per hour
  lat: number; // storm axis latitude at arrival
  tilt: number; // lat change per deg lon
  width: number; // deg, north-south half-width
  length: number; // deg, east-west half-length
  peak: number; // mm per hour at the core
}
const STORMS: Storm[] = [
  { startH: 28, speed: 0.1, lat: 33.8, tilt: -0.25, width: 1.5, length: 2.2, peak: 3.4 },
  { startH: 118, speed: 0.12, lat: 34.6, tilt: -0.1, width: 1.2, length: 2.0, peak: 2.4 },
  { startH: 245, speed: 0.09, lat: 33.0, tilt: -0.3, width: 1.8, length: 2.8, peak: 3.8 },
];

/** Tiny deterministic hash noise in [0,1). */
function noise(x: number, y: number, t: number, seed: number): number {
  let h = Math.imul(Math.floor(x * 7) + 374761393, 668265263) ^ Math.imul(Math.floor(y * 7) + 144665, 2246822519);
  h = Math.imul(h ^ (t + seed * 97), 3266489917);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

function precipRate(h: number, lat: number, lon: number, shift: { dLon: number; gain: number }): number {
  let r = 0;
  for (const s of STORMS) {
    const cx = 31 + shift.dLon + (h - s.startH) * s.speed;
    const cy = s.lat + (cx - 31) * s.tilt;
    const dx = (lon - cx) / s.length;
    const dy = (lat - cy) / s.width;
    const env = Math.exp(-(dx * dx + dy * dy));
    // Weaker over land far to the south and east, stronger on high ground
    const oro = 1 + terrain(lat, lon) / 1800;
    r += s.peak * env * oro * Math.exp(-Math.max(0, 33 - lat) / 4);
  }
  return r * shift.gain;
}

interface Config {
  id: ModelId;
  label: string;
  shift: { dLon: number; gain: number };
  seed: number;
}

function buildChunk(cfg: Config, grid: TcfGrid, hours: number[], stepH: number) {
  const n = grid.ny * grid.nx;
  const precip: Float32Array[] = [];
  const snow: Float32Array[] = [];
  const frz: Float32Array[] = [];
  for (const h of hours) {
    const p = new Float32Array(n);
    const s = new Float32Array(n);
    const f = new Float32Array(n);
    for (let iy = 0; iy < grid.ny; iy++) {
      const lat = grid.lat0 + grid.dlat * iy;
      for (let ix = 0; ix < grid.nx; ix++) {
        const lon = grid.lon0 + grid.dlon * ix;
        const i = iy * grid.nx + ix;
        // Average the rate over the step for a smoother look
        let rate = 0;
        for (let k = 0; k < stepH; k += 1) rate += precipRate(h - k, lat, lon, cfg.shift);
        rate /= stepH;
        const jitter = 0.85 + 0.3 * noise(lon, lat, h, cfg.seed);
        const amount = rate * stepH * jitter;
        const frzl = freezingLevel(h, lat);
        const zGrid = terrain(lat, lon, 1.6); // the model sees smoothed terrain
        const frac = Math.min(1, Math.max(0, (zGrid - (frzl - 300)) / 300 + 0.5));
        p[i] = amount < 0.05 ? 0 : amount;
        s[i] = p[i] * frac * 0.7;
        f[i] = frzl;
      }
    }
    precip.push(p);
    snow.push(s);
    frz.push(f);
  }
  const times = hours.map((h) => new Date(RUN + h * 3600e3).toISOString().replace(":00.000Z", "Z"));
  return encodeTcf({
    grid,
    times,
    vars: [
      { spec: SPECS.precip, data: precip },
      { spec: SPECS.snow, data: snow },
      { spec: SPECS.frzlvl, data: frz },
    ],
  });
}

function range(from: number, to: number, step: number): number[] {
  const out: number[] = [];
  for (let h = from; h <= to; h += step) out.push(h);
  return out;
}

function gridFor(step: number): TcfGrid {
  const nx = Math.round((DOMAIN.lon[1] - DOMAIN.lon[0]) / step) + 1;
  const ny = Math.round((DOMAIN.lat[1] - DOMAIN.lat[0]) / step) + 1;
  return { lat0: DOMAIN.lat[1], lon0: DOMAIN.lon[0], dlat: -step, dlon: step, ny, nx };
}

function main() {
  mkdirSync(OUT, { recursive: true });
  const configs: Config[] = [
    { id: "ecmwf", label: "ECMWF IFS 0.25° (demo)", shift: { dLon: 0, gain: 1 }, seed: 1 },
    { id: "gfs", label: "GFS 0.25° (demo)", shift: { dLon: 0.7, gain: 1.15 }, seed: 2 },
  ];
  const models: Manifest["models"] = {};
  for (const cfg of configs) {
    const chunks: ManifestChunk[] = [];
    const defs = [
      { name: "d01-07", from: 0, to: 168, step: 3, grid: 0.25 },
      { name: "d08-15", from: 168, to: 360, step: 6, grid: 0.5 },
    ];
    let maxSnow = 0;
    let maxRain = 0;
    for (const d of defs) {
      const hours = range(d.from + d.step, d.to, d.step);
      const bytes = gzipSync(buildChunk(cfg, gridFor(d.grid), hours, d.step), { level: 9 });
      const file = `${cfg.id}-${d.name}.tcf.gz`;
      writeFileSync(join(OUT, file), bytes);
      chunks.push({
        url: `/demo/${file}`,
        fromHour: d.from,
        toHour: d.to,
        stepHours: d.step,
        grid: d.grid,
        bytes: bytes.length,
      });
      for (const h of hours) {
        const g = gridFor(d.grid);
        for (let iy = 0; iy < g.ny; iy++) {
          for (let ix = 0; ix < g.nx; ix++) {
            const lat = g.lat0 + g.dlat * iy;
            const lon = g.lon0 + g.dlon * ix;
            const p = precipRate(h, lat, lon, cfg.shift) * d.step;
            maxRain = Math.max(maxRain, p);
            maxSnow = Math.max(maxSnow, p * 0.7);
          }
        }
      }
    }
    const model: ManifestModel = {
      label: cfg.label,
      source: "demo",
      run: new Date(RUN).toISOString().replace(":00.000Z", "Z"),
      availableAt: new Date(RUN + 6 * 3600e3).toISOString().replace(":00.000Z", "Z"),
      chunks,
      summary: { maxSnowCm: Math.round(maxSnow * 10) / 10, maxRainMm: Math.round(maxRain * 10) / 10 },
    };
    models[cfg.id] = model;
  }
  const manifest: Manifest = {
    schema: 1,
    generatedAt: new Date(RUN + 6 * 3600e3).toISOString(),
    demo: true,
    domain: DOMAIN,
    models,
    attribution: ["demo"],
  };
  writeFileSync(join(OUT, "latest.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log("wrote", OUT);
  for (const [id, m] of Object.entries(models)) {
    console.log(id, m!.chunks.map((c) => `${c.url} ${(c.bytes / 1024).toFixed(0)} KB`).join(", "));
  }
}

main();
