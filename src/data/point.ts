import { MODELS, type ModelId } from "@/lib/models";
import { displayCountry } from "@/lib/placeNames";

export interface PointBucket {
  /** End of the 3-hour bucket, ms since epoch. */
  ms: number;
  snow: number; // cm
  rain: number; // mm
}

export interface PointForecast {
  elevation: number | null;
  buckets: PointBucket[];
  /** Estimated snow line (freezing level minus 300 m) at the first bucket, metres. */
  snowLineM: number | null;
}

const SNOW_RATIO = 0.7;

type Hourly = Record<string, unknown>;

/** Open-Meteo names keys plain for one model, or with a "_<model>" suffix when several are requested. */
function series(h: Hourly, name: string, model: string): (number | null)[] | null {
  const a = h[name] ?? h[`${name}_${model}`];
  return Array.isArray(a) ? (a as (number | null)[]) : null;
}

/** Parses an Open-Meteo hourly response into 3-hour buckets for the next `hours` hours. */
export function parsePoint(json: unknown, model: ModelId, nowMs: number, hours = 48): PointForecast | null {
  if (!json || typeof json !== "object") return null;
  const j = json as { hourly?: Hourly; elevation?: unknown };
  const h = j.hourly;
  const times = h?.time;
  if (!h || !Array.isArray(times)) return null;
  const om = MODELS[model].openMeteoModel;
  if (!om) return null;
  const precip = series(h, "precipitation", om);
  const snowfall = series(h, "snowfall", om);
  if (!precip || !snowfall) return null;
  const frz = series(h, "freezing_level_height", om);

  const hourMs = times.map((s) => Date.parse(`${String(s)}Z`));
  const at = new Map<number, number>();
  hourMs.forEach((ms, i) => at.set(ms, i));

  const first = Math.ceil(nowMs / (3 * 3600e3)) * 3 * 3600e3;
  const buckets: PointBucket[] = [];
  for (let end = first; end < nowMs + hours * 3600e3; end += 3 * 3600e3) {
    let p = 0;
    let s = 0;
    let seen = 0;
    for (let k = 0; k < 3; k++) {
      const i = at.get(end - k * 3600e3);
      if (i === undefined) continue;
      const pv = precip[i];
      const sv = snowfall[i];
      if (pv === null || sv === null || !Number.isFinite(pv) || !Number.isFinite(sv)) continue;
      p += pv;
      s += sv;
      seen++;
    }
    if (!seen) continue;
    buckets.push({ ms: end, snow: s, rain: Math.max(0, p - s / SNOW_RATIO) });
  }
  if (!buckets.length) return null;
  let snowLineM: number | null = null;
  if (frz) {
    const i = at.get(buckets[0].ms);
    const f = i === undefined ? null : frz[i];
    if (f !== null && Number.isFinite(f)) snowLineM = Math.max(0, Math.round((f - 300) / 50) * 50);
  }
  const elevation = typeof j.elevation === "number" ? Math.round(j.elevation) : null;
  return { elevation, buckets, snowLineM };
}

export async function fetchPoint(lat: number, lng: number, model: ModelId, nowMs: number, signal?: AbortSignal): Promise<PointForecast> {
  const om = MODELS[model].openMeteoModel;
  // A model Open-Meteo does not serve under a known id (GEM): no request; the popup shows the map's own grid values.
  if (!om) throw new Error(`no Open-Meteo model id for ${model}`);
  const url =
    "https://api.open-meteo.com/v1/forecast" +
    `?latitude=${lat.toFixed(4)}&longitude=${lng.toFixed(4)}` +
    "&hourly=precipitation,snowfall,freezing_level_height" +
    `&models=${om}&forecast_days=3&timezone=GMT`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`point forecast HTTP ${res.status}`);
  const parsed = parsePoint(await res.json(), model, nowMs);
  if (!parsed) throw new Error("point forecast had no usable data");
  return parsed;
}

export interface Place {
  name: string;
  detail: string;
  lat: number;
  lng: number;
  elevation: number | null;
}

/**
 * "Region, Country" subtitle for a geocoding result. The country goes through displayCountry(), so
 * results the geocoder labels Israel (or a Palestinian-territories variant) show "Palestine"/"فلسطين".
 */
export function placeDetail(r: Record<string, unknown>, lang: "ar" | "en"): string {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const country = str(r.country) || str(r.country_code) ? displayCountry(str(r.country), lang, str(r.country_code)) : "";
  const admin1 = str(r.admin1);
  return [admin1 && admin1 !== country ? admin1 : null, country || null].filter(Boolean).join(lang === "ar" ? "، " : ", ");
}

/** Open-Meteo geocoding. Results are limited to the forecast domain (plus a margin). */
export async function searchPlaces(
  query: string,
  lang: "ar" | "en",
  domain: { lat: [number, number]; lon: [number, number] },
  signal?: AbortSignal,
): Promise<Place[]> {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=10&language=${lang}&format=json`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`geocoding HTTP ${res.status}`);
  const json = (await res.json()) as { results?: Record<string, unknown>[] };
  const m = 1.5;
  return (json.results ?? [])
    .filter((r) => {
      const la = r.latitude as number;
      const lo = r.longitude as number;
      return la >= domain.lat[0] - m && la <= domain.lat[1] + m && lo >= domain.lon[0] - m && lo <= domain.lon[1] + m;
    })
    .slice(0, 6)
    .map((r) => ({
      name: String(r.name),
      detail: placeDetail(r, lang),
      lat: r.latitude as number,
      lng: r.longitude as number,
      elevation: typeof r.elevation === "number" ? Math.round(r.elevation) : null,
    }));
}
