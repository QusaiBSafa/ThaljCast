import { describe, expect, it } from "vitest";
import { apiRunParam, decideRun, estimateRunMeta, latestAllowedRun, formatRun, parseRun, runKey, urlForRun } from "./runs";

const d = (s: string) => new Date(s);
const meta = (init: string, availableAt: string) => ({ init: d(init), availableAt: d(availableAt) });
const now = d("2026-12-07T12:00:00Z");

describe("run formats", () => {
  it("formats and parses the manifest run string", () => {
    expect(formatRun(d("2026-12-07T00:00:00Z"))).toBe("2026-12-07T00:00Z");
    expect(parseRun("2026-12-07T12:00Z").toISOString()).toBe("2026-12-07T12:00:00.000Z");
  });

  it("builds the folder key and the API run parameter", () => {
    expect(runKey(d("2026-12-07T12:00:00Z"))).toBe("2026120712");
    expect(apiRunParam(d("2026-12-07T12:00:00Z"))).toBe("2026-12-07T12:00");
  });
});

describe("decideRun", () => {
  const fresh = meta("2026-12-07T00:00:00Z", "2026-12-07T08:05:00Z");

  it("fetches when nothing is published yet", () => {
    expect(decideRun({ meta: fresh, now, force: false })).toEqual({ fetch: true });
  });

  it("fetches a newer run", () => {
    expect(decideRun({ meta: fresh, currentRun: "2026-12-06T12:00Z", now, force: false })).toEqual({ fetch: true });
  });

  it("skips the run that is already published", () => {
    const r = decideRun({ meta: fresh, currentRun: "2026-12-07T00:00Z", now, force: false });
    expect(r.fetch).toBe(false);
  });

  it("skips an older run than the published one", () => {
    const r = decideRun({ meta: fresh, currentRun: "2026-12-07T12:00Z", now, force: false });
    expect(r.fetch).toBe(false);
  });

  it("skips init hours other than 00 and 12", () => {
    for (const hour of ["06", "18"]) {
      const m = meta(`2026-12-07T${hour}:00:00Z`, "2026-12-07T11:00:00Z");
      expect(decideRun({ meta: m, now: d("2026-12-07T20:00:00Z"), force: false }).fetch).toBe(false);
    }
  });

  it("steps a 06 or 18 run back to the 00 or 12 run before it", () => {
    const a = latestAllowedRun(meta("2026-12-07T06:00:00Z", "2026-12-07T10:00:00Z"));
    expect(a.init.toISOString()).toBe("2026-12-07T00:00:00.000Z");
    expect(a.availableAt.toISOString()).toBe("2026-12-07T04:00:00.000Z");
    const b = latestAllowedRun(meta("2026-12-07T18:00:00Z", "2026-12-07T22:30:00Z"));
    expect(b.init.toISOString()).toBe("2026-12-07T12:00:00.000Z");
    expect(b.availableAt.toISOString()).toBe("2026-12-07T16:30:00.000Z");
    const keep = meta("2026-12-07T12:00:00Z", "2026-12-07T16:00:00Z");
    expect(latestAllowedRun(keep)).toBe(keep);
  });

  it("skips a run that became available less than 10 minutes ago", () => {
    const m = meta("2026-12-07T00:00:00Z", "2026-12-07T11:55:00Z");
    expect(decideRun({ meta: m, now, force: false }).fetch).toBe(false);
    expect(decideRun({ meta: m, now: d("2026-12-07T12:05:01Z"), force: false }).fetch).toBe(true);
  });

  it("--force ignores 'not newer' and availability age, but not the init hour", () => {
    const young = meta("2026-12-07T00:00:00Z", "2026-12-07T11:59:00Z");
    expect(decideRun({ meta: young, currentRun: "2026-12-07T00:00Z", now, force: true }).fetch).toBe(true);
    const wrongHour = meta("2026-12-07T06:00:00Z", "2026-12-07T10:00:00Z");
    expect(decideRun({ meta: wrongHour, now, force: true }).fetch).toBe(false);
  });
});

describe("estimateRunMeta", () => {
  it("picks the latest 00/12 cycle that is old enough", () => {
    expect(formatRun(estimateRunMeta(d("2026-12-07T09:00:00Z"), 8).init)).toBe("2026-12-07T00:00Z");
    expect(formatRun(estimateRunMeta(d("2026-12-07T07:59:00Z"), 8).init)).toBe("2026-12-06T12:00Z");
    expect(formatRun(estimateRunMeta(d("2026-12-07T20:30:00Z"), 8).init)).toBe("2026-12-07T12:00Z");
  });
});

describe("urlForRun", () => {
  it("swaps the run folder in a stored URL", () => {
    const url = "https://x.public.blob.vercel-storage.com/runs/gfs/2026120712/d01-07.tcf.gz";
    expect(urlForRun(url, d("2026-12-07T12:00:00Z"), d("2026-12-05T00:00:00Z"))).toBe(
      "https://x.public.blob.vercel-storage.com/runs/gfs/2026120500/d01-07.tcf.gz",
    );
  });
});
