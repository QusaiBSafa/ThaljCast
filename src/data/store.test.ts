import { describe, expect, it } from "vitest";
import type { ManifestModel } from "@/lib/manifest";
import { encodeTcf, parseTcf } from "@/lib/tcf";
import { buildStores, ModelStore } from "./store";

// SYNTHETIC: a 2 x 2 grid, one 3-hour step; precipitation 2 mm everywhere, snow 0.7 cm (= 1 mm of water) when present.
const grid = { lat0: 37, lon0: 32.5, dlat: -0.25, dlon: 0.25, ny: 2, nx: 2 };
const spec = (name: string, unit: string) => ({ name, unit, scale: 0.1, offset: 0, accum: "step" as const });

function chunk(withSnow: boolean): Uint8Array {
  const vars = [{ spec: spec("precip", "mm"), data: [new Float32Array(4).fill(2)] }];
  if (withSnow) vars.push({ spec: spec("snow", "cm"), data: [new Float32Array(4).fill(0.7)] });
  return encodeTcf({ grid, times: ["2026-12-07T03:00Z"], vars });
}

function info(layers?: ("snow" | "rain")[]): ManifestModel {
  return {
    label: "x",
    source: "grib",
    run: "2026-12-07T00:00Z",
    availableAt: "2026-12-07T06:00Z",
    chunks: [{ url: "x", fromHour: 0, toHour: 3, stepHours: 3, grid: 0.25, bytes: 1 }],
    ...(layers ? { layers } : {}),
  };
}

function store(id: "ecmwf" | "gem", layers: ("snow" | "rain")[] | undefined, withSnow: boolean): ModelStore {
  const s = new ModelStore(id, info(layers), false, Date.parse("2026-12-07T00:00Z"));
  s.accept(0, parseTcf(chunk(withSnow)));
  return s;
}

describe("ModelStore layers", () => {
  it("a model without a layers list shows both layers (rain = precipitation minus the water in snow)", () => {
    const s = store("ecmwf", undefined, true);
    expect(s.supports("snow") && s.supports("rain")).toBe(true);
    expect(s.layerValues(0, "snow")![0]).toBeCloseTo(0.7, 5);
    expect(s.layerValues(0, "rain")![0]).toBeCloseTo(1, 1);
  });

  it("a rain-only model has no snow layer at all and shows all precipitation as rain", () => {
    const s = store("gem", ["rain"], false);
    expect(s.supports("snow")).toBe(false);
    expect(s.layerValues(0, "snow")).toBeNull();
    expect(s.total(0, "snow", 0)).toBeNull();
    expect(s.maxOf(0, "snow")).toBe(0);
    expect(s.layerValues(0, "rain")![0]).toBeCloseTo(2, 5);
  });

  it("ignores model ids this build does not know", () => {
    const stores = buildStores({ schema: 1, generatedAt: "", domain: { lat: [27.5, 37], lon: [32.5, 40] }, attribution: [], models: { gem: info(["rain"]), ...({ nam: info() } as object) } }, 0);
    expect(Object.keys(stores)).toEqual(["gem"]);
  });
});
