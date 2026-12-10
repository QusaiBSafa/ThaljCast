import type { Manifest } from "./manifest";

/**
 * What the About dialog and the map's attribution control must credit, derived from `manifest.attribution`
 * (written by the ingest pipeline from each model's data source).
 *
 * "legacy": the data came from Open-Meteo (key "open-meteo"), or it is the demo dataset, or the list is empty or
 * unknown. The text is exactly what the site showed before the direct pipeline existed.
 * "direct": the data came straight from ECMWF open data, NOAA GFS, DWD ICON and/or ECCC GEM files (no "open-meteo" key). Their licences
 * ask for specific credit and for saying that ThaljCast modified the data; Open-Meteo is then credited for the
 * point forecast popup only, which still calls its API from the browser.
 */
export type AttributionInfo =
  | { mode: "legacy" }
  | { mode: "direct"; ecmwf: boolean; noaa: boolean; year: string; dwd?: true; eccc?: true };

type Source = Pick<Manifest, "attribution" | "demo" | "generatedAt">;

export function attributionInfo(manifest: Source | null | undefined): AttributionInfo {
  if (!manifest || manifest.demo || !Array.isArray(manifest.attribution)) return { mode: "legacy" };
  const keys = manifest.attribution;
  const ecmwf = keys.includes("ecmwf");
  const noaa = keys.includes("noaa");
  const dwd = keys.includes("dwd");
  const eccc = keys.includes("eccc");
  if (keys.includes("open-meteo") || (!ecmwf && !noaa && !dwd && !eccc)) return { mode: "legacy" };
  const year = /^\d{4}/.exec(manifest.generatedAt ?? "")?.[0] ?? "";
  // dwd and eccc exist only when true, so the info of a two-model manifest is exactly what it was before them.
  return { mode: "direct", ecmwf, noaa, year, ...(dwd ? { dwd: true as const } : {}), ...(eccc ? { eccc: true as const } : {}) };
}

/** Text of the map's custom attribution (English, like the existing one). */
export function mapAttribution(info: AttributionInfo): string {
  if (info.mode === "legacy") return "Open-Meteo · ECMWF · NOAA";
  const parts = [info.ecmwf && "ECMWF", info.noaa && "NOAA GFS", info.dwd && "DWD ICON", info.eccc && "ECCC GEM"].filter(Boolean);
  return `${parts.join(" · ")} (modified)`;
}
