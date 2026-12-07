import { describe, expect, it } from "vitest";
import { chartTicks } from "./MiniChart";

const H = 3600e3;
/** Bars every 3 h for a week, then every 6 h: like the area summary's "whole forecast" window. */
function bars(start: number) {
  const out: { ms: number; v: number }[] = [];
  for (let h = 3; h <= 168; h += 3) out.push({ ms: start + h * H, v: 1 });
  for (let h = 174; h <= 360; h += 6) out.push({ ms: start + h * H, v: 1 });
  return out;
}

describe("chartTicks", () => {
  it("labels days in time order, without collisions, for long windows", () => {
    const b = bars(Date.UTC(2026, 11, 7, 12));
    for (const lang of ["en", "ar"] as const) {
      const ticks = chartTicks(lang, b, 300);
      expect(ticks.length).toBeGreaterThan(2);
      const bw = 300 / b.length;
      for (let i = 1; i < ticks.length; i++) {
        expect(ticks[i].at).toBeGreaterThan(ticks[i - 1].at);
        expect((ticks[i].at - ticks[i - 1].at) * bw).toBeGreaterThanOrEqual(lang === "ar" ? 64 : 44);
      }
      // Each tick is at the first bar of a new day, and says which day
      for (const t of ticks) {
        expect(t.centred).toBe(false);
        if (t.at > 0) expect(new Date(b[t.at].ms - 1).getDate()).not.toBe(new Date(b[t.at - 1].ms - 1).getDate());
        expect(t.text).toMatch(String(new Date(b[t.at].ms - 1).getDate()));
      }
    }
  });

  it("uses times for windows up to 30 hours", () => {
    const b = bars(Date.UTC(2026, 11, 7, 12)).slice(0, 8);
    const ticks = chartTicks("en", b, 300);
    expect(ticks.map((t) => t.at)).toEqual([0, 4, 7]);
    expect(ticks.every((t) => t.centred && /\d\d:\d\d/.test(t.text))).toBe(true);
  });

  it("handles no bars", () => {
    expect(chartTicks("en", [])).toEqual([]);
  });
});
