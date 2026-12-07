import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseTcf } from "../../src/lib/tcf";
import { buildChunk, CHUNKS, chunkGrid, validateSlices } from "./build";
import { gridPoints } from "./grid";
import { MAX_HOUR, type PointHourly } from "./openmeteo";

const run = new Date("2026-12-07T00:00:00Z");

/** Hourly data with a constant value per variable for hours 1..MAX_HOUR. */
function constantPoint(precip: number, snow: number, frzlvl: number): PointHourly {
  const make = (v: number) => Float32Array.from({ length: MAX_HOUR + 1 }, (_, h) => (h === 0 ? NaN : v));
  return { precip: make(precip), snow: make(snow), frzlvl: make(frzlvl) };
}

function allPoints(def: (typeof CHUNKS)[number], point: (i: number) => PointHourly): PointHourly[] {
  return gridPoints(chunkGrid(def)).map((_, i) => point(i));
}

describe("buildChunk round trip", () => {
  it("chunk 1: 56 steps on the 39 x 31 grid, 3 h buckets summed", () => {
    const built = buildChunk(CHUNKS[0], run, allPoints(CHUNKS[0], () => constantPoint(0.5, 0.2, 1234)));
    const tcf = parseTcf(gunzipSync(built.gz));
    expect(tcf.header.grid).toMatchObject({ lat0: 37, lon0: 32.5, dlat: -0.25, dlon: 0.25, ny: 39, nx: 31 });
    expect(tcf.times).toHaveLength(56);
    expect(tcf.times[0]).toBe("2026-12-07T03:00Z");
    expect(tcf.times[55]).toBe("2026-12-14T00:00Z");
    expect(tcf.header.vars.map((v) => v.name)).toEqual(["precip", "snow", "frzlvl"]);
    expect(tcf.get("precip", 0)[0]).toBeCloseTo(1.5, 5);
    expect(tcf.get("snow", 55)[1208]).toBeCloseTo(0.6, 5);
    expect(tcf.get("frzlvl", 10)[100]).toBeCloseTo(1230, -1); // 10 m steps
  });

  it("chunk 2: 32 steps on the 20 x 16 grid, 6 h buckets, ending at +360 h", () => {
    const built = buildChunk(CHUNKS[1], run, allPoints(CHUNKS[1], () => constantPoint(1, 0, 900)));
    const tcf = parseTcf(gunzipSync(built.gz));
    expect(tcf.header.grid).toMatchObject({ dlat: -0.5, dlon: 0.5, ny: 20, nx: 16 });
    expect(tcf.times).toHaveLength(32);
    expect(tcf.times[0]).toBe("2026-12-14T06:00Z"); // +174 h
    expect(tcf.times[31]).toBe("2026-12-22T00:00Z"); // +360 h
    expect(tcf.get("precip", 31)[319]).toBeCloseTo(6, 5);
  });

  it("keeps null hours as missing cells instead of under-counting", () => {
    const points = allPoints(CHUNKS[0], (i) => {
      const p = constantPoint(0.5, 0.2, 1000);
      if (i === 0) p.precip[5] = NaN; // inside the bucket ending at +6 h
      return p;
    });
    const tcf = parseTcf(gunzipSync(buildChunk(CHUNKS[0], run, points).gz));
    expect(tcf.get("precip", 0)[0]).toBeCloseTo(1.5, 5);
    expect(tcf.get("precip", 1)[0]).toBeNaN();
    expect(tcf.get("precip", 1)[1]).toBeCloseTo(1.5, 5);
  });

  it("tolerates up to 5% missing cells", () => {
    const points = allPoints(CHUNKS[0], (i) => {
      const p = constantPoint(0.5, 0.2, 1000);
      if (i % 40 === 0) p.precip.fill(NaN); // 2.5% of cells
      return p;
    });
    expect(() => buildChunk(CHUNKS[0], run, points)).not.toThrow();
  });

  it("rejects data with too many missing cells", () => {
    const points = allPoints(CHUNKS[0], (i) => {
      const p = constantPoint(0.5, 0.2, 1000);
      if (i % 10 === 0) p.precip.fill(NaN); // 10% of cells
      return p;
    });
    expect(() => buildChunk(CHUNKS[0], run, points)).toThrow(/precip.*finite/);
  });

  it("writes the chunk without frzlvl, with a warning, when the model has no freezing level", () => {
    const point = constantPoint(0.5, 0.2, NaN);
    const built = buildChunk(CHUNKS[0], run, allPoints(CHUNKS[0], () => point));
    expect(parseTcf(gunzipSync(built.gz)).hasVar("frzlvl")).toBe(false);
    expect(built.warnings[0]).toMatch(/frzlvl/);
  });

  it("reports the largest step snowfall and rainfall", () => {
    const points = allPoints(CHUNKS[0], (i) => (i === 7 ? constantPoint(2, 0.7, 1000) : constantPoint(0.1, 0, 1000)));
    const built = buildChunk(CHUNKS[0], run, points);
    expect(built.maxSnowCm).toBeCloseTo(2.1, 4); // 3 h * 0.7 cm
    expect(built.maxRainMm).toBeCloseTo(3, 4); // 6 mm precip minus 2.1 cm / 0.7 = 3 mm of snow water
  });

  it("with partial coverage (--max-points) builds a file where the other cells are missing", () => {
    const points = gridPoints(chunkGrid(CHUNKS[0])).slice(0, 10).map(() => constantPoint(0.5, 0.2, 1000));
    const tcf = parseTcf(gunzipSync(buildChunk(CHUNKS[0], run, points).gz));
    expect(tcf.get("precip", 0)[9]).toBeCloseTo(1.5, 5);
    expect(tcf.get("precip", 0)[10]).toBeNaN();
  });
});

describe("validateSlices", () => {
  const slices = (precip: number, snow: number) => ({
    precip: [Float32Array.of(precip, precip)],
    snow: [Float32Array.of(snow, snow)],
  });

  it("accepts sane values", () => {
    expect(() => validateSlices(slices(10, 2), 1, 1)).not.toThrow();
  });

  it("rejects a wrong step count", () => {
    expect(() => validateSlices(slices(10, 2), 2, 1)).toThrow(/steps/);
  });

  it("rejects precipitation above 500 mm or below 0", () => {
    expect(() => validateSlices(slices(501, 0), 1, 1)).toThrow(/precip/);
    expect(() => validateSlices(slices(-0.1, 0), 1, 1)).toThrow(/precip/);
  });

  it("rejects negative snow", () => {
    expect(() => validateSlices(slices(1, -0.1), 1, 1)).toThrow(/snow/);
  });
});
