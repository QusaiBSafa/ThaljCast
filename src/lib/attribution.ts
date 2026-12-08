import type { Manifest } from "./manifest";

/**
 * What the About dialog and the map's attribution control must credit, derived from `manifest.attribution`
 * (written by the ingest pipeline from each model's data source).
 *
 * "legacy": the data came from Open-Meteo (key "open-meteo"), or it is the demo dataset, or the list is empty or
 * unknown. The text is exactly what the site showed before the direct pipeline existed.
 * "direct": the data came straight from ECMWF open data and/or NOAA GFS files (no "open-meteo" key). Their licences
 * ask for specific credit and for saying that ThaljCast modified the data; Open-Meteo is then credited for the
 * point forecast popup only, which still calls its API from the browser.
 */
export type AttributionInfo =
  | { mode: "legacy" }
  | { mode: "direct"; ecmwf: boolean; noaa: boolean; year: string };

type Source = Pick<Manifest, "attribution" | "demo" | "generatedAt">;

export function attributionInfo(manifest: Source | null | undefined): AttributionInfo {
  if (!manifest || manifest.demo || !Array.isArray(manifest.attribution)) return { mode: "legacy" };
  const keys = manifest.attribution;
  const ecmwf = keys.includes("ecmwf");
  const noaa = keys.includes("noaa");
  if (keys.includes("open-meteo") || (!ecmwf && !noaa)) return { mode: "legacy" };
  const year = /^\d{4}/.exec(manifest.generatedAt ?? "")?.[0] ?? "";
  return { mode: "direct", ecmwf, noaa, year };
}

/** Text of the map's custom attribution (English, like the existing one). */
export function mapAttribution(info: AttributionInfo): string {
  if (info.mode === "legacy") return "Open-Meteo · ECMWF · NOAA";
  const parts = [info.ecmwf && "ECMWF", info.noaa && "NOAA GFS"].filter(Boolean);
  return `${parts.join(" · ")} (modified)`;
}
