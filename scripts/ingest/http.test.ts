import { describe, expect, it, vi } from "vitest";
import { getJson, HttpError, type HttpDeps } from "./http";
import { buildUrl, batchWeight, getModel, hourlyVariables } from "./openmeteo";
import { callWeight, createPacer } from "./pacing";

function fakeHttp(responses: (Response | Error)[]): HttpDeps & { sleeps: number[]; calls: number } {
  const state = { sleeps: [] as number[], calls: 0 };
  return {
    get sleeps() {
      return state.sleeps;
    },
    get calls() {
      return state.calls;
    },
    sleep: async (ms) => {
      state.sleeps.push(ms);
    },
    fetch: async () => {
      const next = responses[state.calls++];
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("getJson retries", () => {
  it("retries 429 and 5xx with 30, 60, 120 s backoff and then succeeds", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const http = fakeHttp([json({}, 429), json({}, 503), json({}, 500), json({ ok: 1 })]);
    await expect(getJson("https://x", http)).resolves.toEqual({ ok: 1 });
    expect(http.sleeps).toEqual([30_000, 60_000, 120_000]);
  });

  it("gives up after the last backoff", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const http = fakeHttp([json({}, 429), json({}, 429), json({}, 429), json({}, 429)]);
    await expect(getJson("https://x", http)).rejects.toThrow(/429/);
    expect(http.calls).toBe(4);
  });

  it("retries network errors", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const http = fakeHttp([new TypeError("fetch failed"), json({ ok: 1 })]);
    await expect(getJson("https://x", http)).resolves.toEqual({ ok: 1 });
  });

  it("does not retry other 4xx errors", async () => {
    const http = fakeHttp([json({ error: true, reason: "bad run" }, 400)]);
    await expect(getJson("https://x", http)).rejects.toBeInstanceOf(HttpError);
    expect(http.calls).toBe(1);
  });
});

describe("call weight and pacing", () => {
  it("applies nLocations * max(days/14,1) * max(variables/10,1)", () => {
    expect(callWeight(250, 3, 7)).toBe(250);
    expect(callWeight(250, 15, 14)).toBe(375);
    expect(callWeight(1, 15, 28)).toBe(3);
  });

  it("weights the real batches", () => {
    const gfs = getModel("gfs", {});
    const ecmwf = getModel("ecmwf", {});
    const week = { fromHour: 1, toHour: 168 };
    expect(batchWeight(gfs, week, 250)).toBe(250);
    expect(hourlyVariables(ecmwf)).toHaveLength(11);
    expect(batchWeight(ecmwf, week, 250)).toBeCloseTo(275, 6);
  });

  it("spaces requests so the weighted budget stays at 500 per minute", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const pacer = createPacer(
      500,
      async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      () => clock,
    );
    await pacer.acquire(250); // first request goes at once
    await pacer.acquire(250); // must wait 30 s
    await pacer.acquire(100);
    expect(sleeps).toEqual([30_000, 30_000]);
  });
});

describe("buildUrl", () => {
  it("pins the run and the window and lists coordinates", () => {
    const url = new URL(
      buildUrl(getModel("gfs", {}), new Date("2026-12-07T00:00:00Z"), { fromHour: 1, toHour: 168 }, [
        { lat: 37, lon: 32.5 },
        { lat: 36.75, lon: 32.5 },
      ]),
    );
    expect(url.origin).toBe("https://single-runs-api.open-meteo.com");
    expect(url.searchParams.get("latitude")).toBe("37,36.75");
    expect(url.searchParams.get("longitude")).toBe("32.5,32.5");
    expect(url.searchParams.get("run")).toBe("2026-12-07T00:00");
    expect(url.searchParams.get("forecast_hours")).toBe("168");
    expect(url.searchParams.get("elevation")).toBe("nan,nan");
    expect(url.searchParams.has("start_hour")).toBe(false);
    expect(url.searchParams.has("end_hour")).toBe(false);
    expect(url.searchParams.get("hourly")).toBe("precipitation,snowfall,freezing_level_height");
  });

  it("lets the environment override the model id", () => {
    expect(getModel("gfs", { OPENMETEO_MODEL_GFS: "ncep_gfs025" }).apiModel).toBe("ncep_gfs025");
  });
});
