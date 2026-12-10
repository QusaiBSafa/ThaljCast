import { describe, expect, it } from "vitest";
import { isModelId, MODEL_ORDER, MODELS, modelsForLayer, modelSupportsLayer, pickActiveModel, REQUIRED_MODELS } from "./models";

const both: { layers?: readonly string[] } = {};
const rainOnly = { layers: ["rain"] as const };

describe("model registry", () => {
  it("lists the four models in display order", () => {
    expect(MODEL_ORDER).toEqual(["ecmwf", "gfs", "icon", "gem"]);
    expect(MODEL_ORDER.map((id) => MODELS[id].shortLabel)).toEqual(["ECMWF", "GFS", "ICON", "GEM"]);
    expect(REQUIRED_MODELS).toEqual(["ecmwf", "gfs"]);
  });

  it("recognises only known ids", () => {
    expect(isModelId("gem")).toBe(true);
    expect(isModelId("icon")).toBe(true);
    for (const x of ["nam", "", "GEM", null, undefined, 3]) expect(isModelId(x)).toBe(false);
  });

  it("only the direct pipeline publishes icon and gem", () => {
    expect(MODEL_ORDER.filter((id) => MODELS[id].directOnly)).toEqual(["icon", "gem"]);
  });
});

describe("layer capability", () => {
  it("treats a missing layers list as both layers (Open-Meteo, GFS, ECMWF manifests)", () => {
    expect(modelSupportsLayer(both, "snow")).toBe(true);
    expect(modelSupportsLayer(both, "rain")).toBe(true);
  });

  it("hides a rain-only model from the snow layer and nothing else", () => {
    expect(modelSupportsLayer(rainOnly, "snow")).toBe(false);
    expect(modelSupportsLayer(rainOnly, "rain")).toBe(true);
    expect(modelSupportsLayer(undefined, "rain")).toBe(false);
  });

  it("offers only supporting models for the layer", () => {
    const avail = { ecmwf: both, gfs: both, icon: both, gem: rainOnly };
    expect(modelsForLayer(avail, "snow")).toEqual(["ecmwf", "gfs", "icon"]);
    expect(modelsForLayer(avail, "rain")).toEqual(["ecmwf", "gfs", "icon", "gem"]);
    expect(modelsForLayer({ ecmwf: both, gfs: both }, "snow")).toEqual(["ecmwf", "gfs"]);
  });
});

describe("pickActiveModel", () => {
  const avail = { ecmwf: both, gfs: both, icon: both, gem: rainOnly };

  it("keeps the preference when it can show the layer", () => {
    expect(pickActiveModel("icon", avail, "snow")).toBe("icon");
    expect(pickActiveModel("gem", avail, "rain")).toBe("gem");
  });

  it("falls back to the first supporting model on the snow layer, and the preference returns on rain", () => {
    expect(pickActiveModel("gem", avail, "snow")).toBe("ecmwf");
    expect(pickActiveModel("gem", avail, "rain")).toBe("gem");
  });

  it("falls back when the preferred model is not in the manifest (?m=gem on a two-model manifest)", () => {
    expect(pickActiveModel("gem", { ecmwf: both, gfs: both }, "snow")).toBe("ecmwf");
    expect(pickActiveModel("ecmwf", { gfs: both }, "snow")).toBe("gfs");
  });

  it("shows the first available model when none supports the layer, and the preference when nothing is available", () => {
    expect(pickActiveModel("ecmwf", { gem: rainOnly }, "snow")).toBe("gem");
    expect(pickActiveModel("ecmwf", {}, "snow")).toBe("ecmwf");
  });
});
