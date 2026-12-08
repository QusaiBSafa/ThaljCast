import { isManifest, type Manifest, type ManifestChunk, type ManifestModel, type ModelId } from "../../src/lib/manifest";
import { DOMAIN } from "./grid";
import { formatRun, parseRun } from "./runs";

/** The newest run plus this many older ones stay in Blob; anything older is pruned. */
export const KEEP_PREVIOUS_RUNS = 3;
/** Where a published run's numbers came from; written to the manifest as `source`. */
export type PublishedSource = "open-meteo" | "grib";

/** Attribution keys each source requires (the UI renders its text from these). */
const SOURCE_ATTRIBUTION: Record<PublishedSource, string[]> = {
  "open-meteo": ["open-meteo", "ecmwf", "noaa"],
  grib: ["ecmwf", "noaa"],
};
const ATTRIBUTION_ORDER = ["open-meteo", "ecmwf", "noaa"];

/** Union of the attribution of every model's source, in a fixed order. Open-Meteo only gives today's list. */
export function attributionFor(models: Manifest["models"]): string[] {
  const keys = new Set<string>();
  for (const m of Object.values(models)) {
    for (const k of SOURCE_ATTRIBUTION[m.source as PublishedSource] ?? []) keys.add(k);
  }
  return ATTRIBUTION_ORDER.filter((k) => keys.has(k));
}

export interface PublishedRun {
  model: ModelId;
  label: string;
  source: PublishedSource;
  run: Date;
  availableAt: Date;
  chunks: ManifestChunk[];
  summary: { maxSnowCm: number; maxRainMm: number };
}

export interface MergeResult {
  manifest: Manifest;
  /** Runs (ISO strings as in the manifest) that fell out of the keep window; their files can be deleted. */
  droppedRuns: string[];
}

/** Parsed manifest JSON, or null when it is not a usable manifest. */
export function asManifest(json: unknown): Manifest | null {
  return isManifest(json) ? json : null;
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

/** Add one model's new run to the existing manifest, keeping the other model's entry untouched. */
export function mergeManifest(existing: Manifest | null, published: PublishedRun, now: Date): MergeResult {
  // A demo manifest holds synthetic models; never carry them into a real one.
  const models: Manifest["models"] = existing && !existing.demo ? { ...existing.models } : {};
  const previous = models[published.model];
  const thisRun = formatRun(published.run);
  const older = [...new Set([previous?.run, ...(previous?.previousRuns ?? [])])]
    .filter((r): r is string => !!r && r !== thisRun)
    .sort((a, b) => parseRun(b).getTime() - parseRun(a).getTime());

  const entry: ManifestModel = {
    label: published.label,
    source: published.source,
    run: thisRun,
    availableAt: formatRun(published.availableAt),
    chunks: published.chunks,
    summary: { maxSnowCm: round1(published.summary.maxSnowCm), maxRainMm: round1(published.summary.maxRainMm) },
    previousRuns: older.slice(0, KEEP_PREVIOUS_RUNS),
  };
  models[published.model] = entry;

  return {
    manifest: {
      schema: 1,
      generatedAt: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
      domain: { lat: [...DOMAIN.lat], lon: [...DOMAIN.lon] },
      models,
      attribution: attributionFor(models),
    },
    droppedRuns: older.slice(KEEP_PREVIOUS_RUNS),
  };
}
