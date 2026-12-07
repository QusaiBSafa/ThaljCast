/**
 * Freezing level from a pressure-level profile, for models where Open-Meteo
 * does not return freezing_level_height (ECMWF IFS 0.25 per the docs).
 * Levels are ordered from the lowest (1000 hPa) to the highest. 700 hPa (about
 * 3 km) is enough for snow questions in the Levant; every extra level adds two
 * variables to the Open-Meteo call weight.
 */
export const PRESSURE_LEVELS_HPA = [1000, 925, 850, 700];

/** Standard lapse rate, used above the top level when the profile never reaches 0 degC. */
const LAPSE_C_PER_M = 0.0065;

/**
 * Height (m) of the first 0 degC crossing going up, interpolated linearly in
 * temperature between the two levels around it. If the lowest level is already
 * at or below 0 degC, that level's height is returned. If the whole profile is
 * above 0 degC, the level is extrapolated from the top level with a standard
 * lapse rate. NaN if any needed value is missing.
 */
export function freezingLevel(tempC: ArrayLike<number>, heightM: ArrayLike<number>): number {
  if (tempC.length === 0 || !Number.isFinite(tempC[0]) || !Number.isFinite(heightM[0])) return NaN;
  if (tempC[0] <= 0) return heightM[0];
  for (let i = 1; i < tempC.length; i++) {
    const t0 = tempC[i - 1];
    const t1 = tempC[i];
    if (!Number.isFinite(t1) || !Number.isFinite(heightM[i])) return NaN;
    if (t1 <= 0) {
      const f = t0 / (t0 - t1);
      return heightM[i - 1] + f * (heightM[i] - heightM[i - 1]);
    }
  }
  const top = tempC.length - 1;
  return heightM[top] + tempC[top] / LAPSE_C_PER_M;
}
