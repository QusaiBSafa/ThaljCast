/**
 * latest.json, schema v1. Written by the ingest pipeline, read by the app.
 * See docs/architecture.md section 3.2.
 */

import type { ModelId } from "./models";

export type { ModelId };

export interface ManifestChunk {
  /** Absolute URL (Blob) or site-relative URL (demo data) of a gzip-wrapped TCF file. */
  url: string;
  /** Valid times in this chunk are > fromHour and <= toHour (hours after run start). */
  fromHour: number;
  toHour: number;
  stepHours: number;
  /** Grid spacing in degrees. */
  grid: number;
  bytes: number;
}

export interface ManifestModel {
  label: string;
  /** Where the numbers came from, e.g. "open-meteo" or "grib". */
  source: string;
  /** Model run start (UTC), ISO 8601, e.g. "2026-12-07T00:00Z". */
  run: string;
  /** When the run was fully available (UTC). */
  availableAt: string;
  chunks: ManifestChunk[];
  summary?: { maxSnowCm?: number; maxRainMm?: number };
  previousRuns?: string[];
  /**
   * Map layers this model can show. Absent = both (every Open-Meteo manifest). A model published without a native
   * snowfall field lists ["rain"]: its chunks carry no `snow` variable and the UI hides it from the snow layer.
   */
  layers?: ("snow" | "rain")[];
}

export interface Manifest {
  schema: 1;
  generatedAt: string;
  /** True only for the built-in synthetic dataset. The UI must show a clear banner. */
  demo?: boolean;
  domain: { lat: [number, number]; lon: [number, number] };
  models: Partial<Record<ModelId, ManifestModel>>;
  attribution: string[];
}

export function isManifest(x: unknown): x is Manifest {
  if (!x || typeof x !== "object") return false;
  const m = x as Partial<Manifest>;
  return m.schema === 1 && typeof m.models === "object" && m.models !== null && Array.isArray(m.domain?.lat);
}
