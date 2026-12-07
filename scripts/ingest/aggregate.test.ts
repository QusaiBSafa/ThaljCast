import { describe, expect, it } from "vitest";
import { bucketSum, sampleAt, sumBuckets, validHours } from "./aggregate";
import { freezingLevel } from "./freezing";

/** Hourly series where element h = h (hour 0 included), so bucket sums are easy to check by hand. */
const ramp = Float32Array.from({ length: 13 }, (_, h) => h);

describe("validHours", () => {
  it("gives bucket end times, excluding the start", () => {
    expect(validHours(0, 12, 3)).toEqual([3, 6, 9, 12]);
    expect(validHours(168, 360, 6).slice(0, 2)).toEqual([174, 180]);
    expect(validHours(0, 168, 3)).toHaveLength(56);
    expect(validHours(168, 360, 6)).toHaveLength(32);
  });
});

describe("bucketSum", () => {
  it("sums the preceding hours T-2, T-1, T for a 3 h bucket", () => {
    expect(bucketSum(ramp, 3, 3)).toBe(1 + 2 + 3);
    expect(bucketSum(ramp, 12, 3)).toBe(10 + 11 + 12);
  });

  it("sums T-5 .. T for a 6 h bucket", () => {
    expect(bucketSum(ramp, 12, 6)).toBe(7 + 8 + 9 + 10 + 11 + 12);
  });

  it("is NaN when any hour in the bucket is null/NaN", () => {
    const withGap = Float32Array.from(ramp);
    withGap[5] = NaN;
    expect(bucketSum(withGap, 6, 3)).toBeNaN(); // hours 4,5,6
    expect(bucketSum(withGap, 9, 3)).toBe(7 + 8 + 9); // next bucket unaffected
  });

  it("is NaN when the bucket reaches outside the series", () => {
    expect(bucketSum(ramp, 20, 3)).toBeNaN();
    expect(bucketSum(ramp, 1, 3)).toBeNaN();
  });
});

describe("sumBuckets and sampleAt", () => {
  it("aggregates every bucket and leaves gaps as NaN", () => {
    const withGap = Float32Array.from(ramp);
    withGap[8] = NaN;
    const sums = sumBuckets(withGap, [3, 6, 9, 12], 3);
    expect(Array.from(sums.slice(0, 2))).toEqual([6, 15]);
    expect(sums[2]).toBeNaN();
    expect(sums[3]).toBe(33);
  });

  it("samples instantaneous values at the valid time", () => {
    const fl = Float32Array.from(ramp, (v) => 1000 + v);
    fl[6] = NaN;
    const out = sampleAt(fl, [3, 6, 9]);
    expect(out[0]).toBe(1003);
    expect(out[1]).toBeNaN();
    expect(out[2]).toBe(1009);
  });
});

describe("freezingLevel from pressure levels", () => {
  const z = [110, 760, 1470, 3010];

  it("interpolates between the levels around the 0 degC crossing", () => {
    // 925 hPa: +4, 850 hPa: -4, crossing halfway between 760 m and 1470 m
    expect(freezingLevel([8, 4, -4, -12], z)).toBeCloseTo(1115, 5);
  });

  it("returns the lowest level height when it is already freezing", () => {
    expect(freezingLevel([-1, -3, -6, -12], z)).toBe(110);
  });

  it("extrapolates with a lapse rate when the whole profile is above 0 degC", () => {
    expect(freezingLevel([20, 15, 10, 6.5], z)).toBeCloseTo(3010 + 1000, 5);
  });

  it("is NaN when data is missing", () => {
    expect(freezingLevel([8, NaN, -4, -12], z)).toBeNaN();
    expect(freezingLevel([], [])).toBeNaN();
  });
});
