import { isManifest, type Manifest, type ManifestChunk, type ManifestModel, type ModelId } from "../../src/lib/manifest";
import { MODELS, type LayerId } from "../../src/lib/models";
import { DOMAIN } from "./grid";
import { formatRun, parseRun } from "./runs";

/** The newest run plus this many older ones stay in Blob; anything older is pruned. */
export const KEEP_PREVIOUS_RUNS = 3;
/** Where a published run's numbers came from; written to the manifest as `source`. */
export type PublishedSource = "open-meteo" | "grib";

/**
 * Attribution keys each source requires (the UI renders its text from these). Open-Meteo repackages ECMWF and NOAA
 * models and is credited for all three. A direct (GRIB) model is credited to its own provider: ecmwf -> ecmwf,
 * gfs -> noaa, icon -> dwd, gem -> eccc (src/lib/models.ts).
 */
const OPEN_METEO_ATTRIBUTION = ["open-meteo", "ecmwf", "noaa"];
const ATTRIBUTION_ORDER = ["open-meteo", "ecmwf", "noaa", "dwd", "eccc"];

/** Union of the attribution of every model's source, in a fixed order. Open-Meteo only gives today's list. */
export function attributionFor(models: Manifest["models"]): string[] {
  const keys = new Set<string>();
  for (const [id, m] of Object.entries(models)) {
    if (m.source === "open-meteo") OPEN_METEO_ATTRIBUTION.forEach((k) => keys.add(k));
    else if (m.source === "grib" && id in MODELS) keys.add(MODELS[id as ModelId].attributionKey);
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
  /** Layers the model can show; written to the manifest only when it excludes one (see ManifestModel.layers). */
  layers?: readonly LayerId[];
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
  // Only a model that lacks a layer says so; every other manifest entry stays exactly as it always was.
  if (published.layers && !(published.layers.includes("snow") && published.layers.includes("rain"))) entry.layers = [...published.layers];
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
