import { fixtureSource, openMeteoPointSource } from "./openmeteo";
import type { Deps } from "./pipeline";
import type { Store } from "./store";

/** Deps for a pipeline run over recorded/synthetic Open-Meteo JSON (tests). */
export function openMeteoFixtureDeps(fixtures: string, store: Store, now: Date): Deps {
  return { source: openMeteoPointSource(fixtureSource(fixtures)), store, now: () => now, fetch };
}
