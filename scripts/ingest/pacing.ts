/** Stay below Open-Meteo's free limit of 600 calls per minute with some margin. */
export const CALLS_PER_MINUTE = 500;

/**
 * Open-Meteo call weight (https://openmeteo.substack.com/p/weather-data-for-multiple-locations,
 * with the 14-day and 10-variable minimums from the author's reply in its comments):
 *   weight = nLocations * max(nDays / 14, 1) * max(nVariables / 10, 1)
 * nVariables counts variables times models. Inferred from the blog, not tested against the live API.
 */
export function callWeight(nLocations: number, nVariables: number, nDays: number): number {
  return nLocations * Math.max(nDays / 14, 1) * Math.max(nVariables / 10, 1);
}

export interface Pacer {
  /** Resolves when a request of this weight may start, and reserves its share of the minute budget. */
  acquire(weight: number): Promise<void>;
}

export function createPacer(
  callsPerMinute: number,
  sleep: (ms: number) => Promise<void>,
  now: () => number = Date.now,
): Pacer {
  let nextFree = 0;
  return {
    async acquire(weight) {
      const wait = nextFree - now();
      if (wait > 0) await sleep(wait);
      nextFree = Math.max(nextFree, now()) + (weight / callsPerMinute) * 60_000;
    },
  };
}
