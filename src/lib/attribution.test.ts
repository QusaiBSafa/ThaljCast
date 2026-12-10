import { describe, expect, it } from "vitest";
import { attributionInfo, mapAttribution } from "./attribution";

const base = { generatedAt: "2026-12-08T10:00:00Z" };

describe("attributionInfo", () => {
  it("keeps today's credit when the manifest lists open-meteo", () => {
    const info = attributionInfo({ ...base, attribution: ["open-meteo", "ecmwf", "noaa"] });
    expect(info).toEqual({ mode: "legacy" });
    expect(mapAttribution(info)).toBe("Open-Meteo · ECMWF · NOAA");
  });

  it("keeps today's credit for the demo dataset, a missing manifest and unknown lists", () => {
    expect(attributionInfo({ ...base, demo: true, attribution: ["demo"] })).toEqual({ mode: "legacy" });
    expect(attributionInfo(null)).toEqual({ mode: "legacy" });
    expect(attributionInfo({ ...base, attribution: [] })).toEqual({ mode: "legacy" });
    expect(attributionInfo({ ...base, attribution: ["demo"] })).toEqual({ mode: "legacy" });
  });

  it("switches to the direct-source credit when open-meteo is absent", () => {
    const info = attributionInfo({ ...base, attribution: ["ecmwf", "noaa"] });
    expect(info).toEqual({ mode: "direct", ecmwf: true, noaa: true, year: "2026" });
    expect(mapAttribution(info)).toBe("ECMWF · NOAA GFS (modified)");
  });

  it("credits only the sources that are present", () => {
    expect(mapAttribution(attributionInfo({ ...base, attribution: ["ecmwf"] }))).toBe("ECMWF (modified)");
    expect(mapAttribution(attributionInfo({ ...base, attribution: ["noaa"] }))).toBe("NOAA GFS (modified)");
  });

  it("tolerates a missing generatedAt", () => {
    expect(attributionInfo({ generatedAt: "", attribution: ["ecmwf"] })).toMatchObject({ mode: "direct", year: "" });
  });

  it("credits DWD ICON and ECCC GEM when the manifest lists them", () => {
    const info = attributionInfo({ ...base, attribution: ["ecmwf", "noaa", "dwd", "eccc"] });
    expect(info).toEqual({ mode: "direct", ecmwf: true, noaa: true, year: "2026", dwd: true, eccc: true });
    expect(mapAttribution(info)).toBe("ECMWF · NOAA GFS · DWD ICON · ECCC GEM (modified)");
    expect(mapAttribution(attributionInfo({ ...base, attribution: ["dwd"] }))).toBe("DWD ICON (modified)");
    expect(mapAttribution(attributionInfo({ ...base, attribution: ["eccc"] }))).toBe("ECCC GEM (modified)");
  });

  it("stays legacy when open-meteo is listed, whatever else is", () => {
    expect(attributionInfo({ ...base, attribution: ["open-meteo", "ecmwf", "noaa", "dwd"] })).toEqual({ mode: "legacy" });
  });
});
