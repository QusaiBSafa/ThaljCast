/**
 * Hourly series are indexed by forecast hour: element h is the value valid at
 * run start + h hours (NaN where unknown). Open-Meteo's precipitation and
 * snowfall are "preceding hour" sums, so the value at hour h covers (h-1, h].
 */

export function validHours(fromHour: number, toHour: number, stepHours: number): number[] {
  const hours: number[] = [];
  for (let h = fromHour + stepHours; h <= toHour; h += stepHours) hours.push(h);
  return hours;
}

/**
 * Sum of the hours end-width+1 .. end (a bucket ending at its valid time).
 * NaN if any hour is missing, so a gap never shows up as a silently low total.
 */
export function bucketSum(hourly: ArrayLike<number>, end: number, width: number): number {
  let sum = 0;
  for (let h = end - width + 1; h <= end; h++) {
    const v = hourly[h];
    if (h < 0 || h >= hourly.length || !Number.isFinite(v)) return NaN;
    sum += v;
  }
  return sum;
}

export function sumBuckets(hourly: ArrayLike<number>, ends: number[], width: number): Float32Array {
  return Float32Array.from(ends, (end) => bucketSum(hourly, end, width));
}

/** Instantaneous value at each valid time (freezing level). */
export function sampleAt(hourly: ArrayLike<number>, ends: number[]): Float32Array {
  return Float32Array.from(ends, (end) => (Number.isFinite(hourly[end]) ? hourly[end] : NaN));
}
