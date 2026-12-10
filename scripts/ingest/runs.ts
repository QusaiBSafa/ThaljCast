import type { ModelId } from "../../src/lib/manifest";
import { MODEL_ORDER, type LayerId } from "../../src/lib/models";

/** Only 00 and 12 UTC runs reach 15 days for both models. */
export const ALLOWED_INIT_HOURS = [0, 12];
/** Open-Meteo advises waiting 10 minutes after a run's availability time. */
export const MIN_AGE_AFTER_AVAILABLE_MS = 10 * 60_000;

export interface RunMeta {
  init: Date;
  availableAt: Date;
  /** Layers the source can provide for this run (GRIB only; absent = both). See ManifestModel.layers. */
  layers?: LayerId[];
}

export type Decision = { fetch: true } | { fetch: false; reason: string };

/** "2026-12-07T00:00Z", the format used in latest.json. */
export function formatRun(d: Date): string {
  return `${d.toISOString().slice(0, 16)}Z`;
}

export function parseRun(s: string): Date {
  return new Date(s.endsWith("Z") ? s.replace("Z", ":00Z") : s);
}

/** "2026120700", the run folder name in Blob. */
export function runKey(d: Date): string {
  return d.toISOString().slice(0, 13).replace(/[-T]/g, "");
}

/** Value of the Single Runs API `run` parameter: UTC, no seconds, no zone. */
export function apiRunParam(d: Date): string {
  return d.toISOString().slice(0, 16);
}

/**
 * The metadata endpoint reports the newest run of any cycle (00, 06, 12, 18). Only 00 and 12 reach 15
 * days, so a 06 or 18 run is replaced by the 00 or 12 run just before it (the same availability delay).
 */
export function latestAllowedRun(meta: RunMeta): RunMeta {
  const hour = meta.init.getUTCHours();
  if (ALLOWED_INIT_HOURS.includes(hour)) return meta;
  const back = (hour % 12) * 3_600_000 + meta.init.getUTCMinutes() * 60_000;
  const init = new Date(meta.init.getTime() - back);
  return { ...meta, init, availableAt: new Date(meta.availableAt.getTime() - back) };
}

export function decideRun(opts: { meta: RunMeta; currentRun?: string; now: Date; force: boolean }): Decision {
  const { meta, currentRun, now, force } = opts;
  if (!ALLOWED_INIT_HOURS.includes(meta.init.getUTCHours())) {
    return { fetch: false, reason: `run ${formatRun(meta.init)} has init hour ${meta.init.getUTCHours()} (only 00 and 12 are used)` };
  }
  if (force) return { fetch: true };
  if (currentRun && meta.init.getTime() <= parseRun(currentRun).getTime()) {
    return { fetch: false, reason: `run ${formatRun(meta.init)} is not newer than published ${currentRun}` };
  }
  const age = now.getTime() - meta.availableAt.getTime();
  if (age < MIN_AGE_AFTER_AVAILABLE_MS) {
    return { fetch: false, reason: `run ${formatRun(meta.init)} became available less than 10 minutes ago` };
  }
  return { fetch: true };
}

/** Latest 00/12 UTC cycle that is at least delayHours old; used only if the metadata endpoint fails. */
export function estimateRunMeta(now: Date, delayHours: number): RunMeta {
  const cutoff = new Date(now.getTime() - delayHours * 3_600_000);
  const cycleHour = cutoff.getUTCHours() >= 12 ? 12 : 0;
  const init = new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth(), cutoff.getUTCDate(), cycleHour));
  return { init, availableAt: new Date(init.getTime() + delayHours * 3_600_000) };
}

/** URL of a run file, derived from the URL of another run's file of the same model (no list() needed). */
export function urlForRun(knownUrl: string, knownRun: Date, targetRun: Date): string {
  return knownUrl.replace(`/${runKey(knownRun)}/`, `/${runKey(targetRun)}/`);
}

/** The models the production (Open-Meteo) pipeline publishes. Unchanged by Stage 2. */
export const ALL_MODELS: ModelId[] = ["ecmwf", "gfs"];
/** Every model the direct GRIB pipeline can publish (--source grib): the production two plus the optional ICON and GEM. */
export const GRIB_MODELS: ModelId[] = [...MODEL_ORDER];
