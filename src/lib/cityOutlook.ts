import { gunzipSync } from "node:zlib";
import { cacheLife, cacheTag } from "next/cache";
import { getManifest } from "./data";
import { sampleBilinear } from "./grid";
import { MODEL_ORDER, modelSupportsLayer, type ModelId } from "./models";
import { parseTcf } from "./tcf";

const SNOW_RATIO = 0.7; // cm of snow per mm of water, same as src/data/store.ts
const SNOW_LINE_BELOW_FRZ = 300; // m, same default as docs/architecture.md section 5

export interface OutlookDay {
  /** Local calendar day in the town's time zone, "YYYY-MM-DD". */
  date: string;
  /** Model-grid snowfall, cm. */
  snowCm: number;
  /** Model-grid rain (precipitation that is not snow), mm. */
  rainMm: number;
  /** Lowest estimated snow line during the day, m (freezing level minus 300 m). Null if unknown. */
  minSnowLineM: number | null;
}

export interface ModelOutlook {
  model: ModelId;
  label: string;
  run: string;
  days: OutlookDay[];
}

export type CityOutlook =
  | { status: "demo" }
  | { status: "unavailable" }
  | { status: "ok"; generatedAt: string; models: ModelOutlook[] };

function localDate(ms: number, timeZone: string): string {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
}

/**
 * Daily snow/rain totals at one point, from the same published grids the map uses. Returns
 * { status: "demo" } for the synthetic demo dataset: landing pages must never show invented
 * storms as if they were a forecast.
 */
export async function getCityOutlook(lat: number, lon: number, timeZone: string): Promise<CityOutlook> {
  "use cache";
  cacheTag("manifest");
  cacheLife({ stale: 60, revalidate: 600, expire: 86400 });

  let manifest;
  try {
    manifest = await getManifest();
  } catch {
    return { status: "unavailable" };
  }
  if (manifest.demo) return { status: "demo" };

  const today = localDate(Date.now(), timeZone);
  const models: ModelOutlook[] = [];
  for (const id of MODEL_ORDER) {
    const m = manifest.models[id];
    if (!m || !m.chunks.length) continue;
    if (!modelSupportsLayer(m, "snow")) continue; // the page is about snow: a rain-only model has nothing to say
    const byDay = new Map<string, OutlookDay>();
    try {
      for (const chunk of m.chunks) {
        if (!chunk.url.startsWith("http")) continue; // real data lives on Blob with absolute URLs
        const res = await fetch(chunk.url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const file = parseTcf(gunzipSync(new Uint8Array(await res.arrayBuffer())));
        const g = file.header.grid;
        const hasFrz = file.hasVar("frzlvl");
        file.times.forEach((iso, t) => {
          const ms = Date.parse(iso);
          // An accumulation step is counted on the day its window ends in, which is close enough for a daily summary
          const date = localDate(ms - 1, timeZone);
          if (date < today) return;
          const snow = Math.max(0, sampleBilinear(file.get("snow", t), g, lon, lat) || 0);
          const precip = Math.max(0, sampleBilinear(file.get("precip", t), g, lon, lat) || 0);
          const frz = hasFrz ? sampleBilinear(file.get("frzlvl", t), g, lon, lat) : NaN;
          const d = byDay.get(date) ?? { date, snowCm: 0, rainMm: 0, minSnowLineM: null };
          d.snowCm += snow;
          d.rainMm += Math.max(0, precip - snow / SNOW_RATIO);
          if (Number.isFinite(frz)) {
            const line = Math.max(0, frz - SNOW_LINE_BELOW_FRZ);
            d.minSnowLineM = d.minSnowLineM === null ? line : Math.min(d.minSnowLineM, line);
          }
          byDay.set(date, d);
        });
      }
    } catch {
      continue; // one model failing should not hide the other
    }
    const days = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
    if (days.length) models.push({ model: id, label: m.label, run: m.run, days });
  }
  if (!models.length) return { status: "unavailable" };
  return { status: "ok", generatedAt: manifest.generatedAt, models };
}
