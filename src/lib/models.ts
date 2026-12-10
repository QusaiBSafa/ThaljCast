/**
 * The forecast models the app knows about: one registry instead of literal lists spread over the code.
 *
 * ecmwf and gfs are published by the production pipeline (Open-Meteo) and by the direct GRIB pipeline; icon and gem exist
 * only in the direct pipeline's preview. A manifest holds whichever models were published (`models` is a partial
 * record), and the UI shows exactly those, in `order`. Unknown ids in a manifest are ignored by the UI.
 */
import type { DictKey } from "../i18n/dict";

export const MODEL_IDS = ["ecmwf", "gfs", "icon", "gem"] as const;
export type ModelId = (typeof MODEL_IDS)[number];

export type LayerId = "snow" | "rain";

export interface ModelSpec {
  id: ModelId;
  /** Position in pickers, pills and lists (ascending). */
  order: number;
  /** Short name for buttons and tables; the same in every language. */
  shortLabel: string;
  /** Dictionary keys for the short and the descriptive name. */
  labelKey: DictKey;
  longKey: DictKey;
  /** Key in `manifest.attribution` that credits this model's provider when its data was read directly from the provider. */
  attributionKey: "ecmwf" | "noaa" | "dwd" | "eccc";
  /** Value of Open-Meteo's `models` parameter for the point popup; undefined = no known Open-Meteo equivalent (the popup then shows the model grid values). */
  openMeteoModel?: string;
  /** True for models that only the direct pipeline publishes (production, via Open-Meteo, never has them). */
  directOnly: boolean;
}

export const MODELS: Record<ModelId, ModelSpec> = {
  ecmwf: { id: "ecmwf", order: 0, shortLabel: "ECMWF", labelKey: "model.ecmwf", longKey: "model.ecmwf.long", attributionKey: "ecmwf", openMeteoModel: "ecmwf_ifs025", directOnly: false },
  gfs: { id: "gfs", order: 1, shortLabel: "GFS", labelKey: "model.gfs", longKey: "model.gfs.long", attributionKey: "noaa", openMeteoModel: "gfs_seamless", directOnly: false },
  // Open-Meteo documents `dwd_icon_global` (data sources section). ASSUMED to serve precipitation, snowfall and freezing level.
  icon: { id: "icon", order: 2, shortLabel: "ICON", labelKey: "model.icon", longKey: "model.icon.long", attributionKey: "dwd", openMeteoModel: "dwd_icon_global", directOnly: true },
  // Open-Meteo's GEM global model id was not confirmed (its docs page only names `cmc_gem_seamless`): no popup request.
  gem: { id: "gem", order: 3, shortLabel: "GEM", labelKey: "model.gem", longKey: "model.gem.long", attributionKey: "eccc", directOnly: true },
};

/** Every model id in display order. */
export const MODEL_ORDER: ModelId[] = [...MODEL_IDS].sort((a, b) => MODELS[a].order - MODELS[b].order);

export function isModelId(x: unknown): x is ModelId {
  return typeof x === "string" && (MODEL_IDS as readonly string[]).includes(x);
}

/** Models that must always work: the production pipeline's. A failure of any other model never blocks publishing these. */
export const REQUIRED_MODELS: ModelId[] = ["ecmwf", "gfs"];

/**
 * Whether a model can show a map layer. `layers` is the per-model capability the pipeline writes to the manifest: a
 * model without a native snowfall field (GEM or ICON, if the files turn out not to have one) lists only "rain" and is
 * hidden from the snow layer; its snow is never estimated. Manifests without the field (all Open-Meteo manifests, and
 * the GRIB ones for ecmwf and gfs) mean "both layers".
 */
export function modelSupportsLayer(model: { layers?: readonly string[] } | null | undefined, layer: LayerId): boolean {
  if (!model) return false;
  return model.layers === undefined ? true : model.layers.includes(layer);
}

/**
 * The model the app shows. `preferred` is what the user (or the URL) chose; it is kept as the preference even while it
 * cannot be shown, so switching back to a layer it supports restores it. When the preferred model is missing from the
 * manifest or has no data for the layer (a rain-only model on the snow layer), the first model in display order that
 * supports the layer is shown; failing that (nothing supports the layer) the first available model.
 */
export function pickActiveModel(
  preferred: ModelId,
  available: Partial<Record<ModelId, { layers?: readonly string[] }>>,
  layer: LayerId,
): ModelId {
  const ids = MODEL_ORDER.filter((id) => available[id]);
  if (available[preferred] && modelSupportsLayer(available[preferred], layer)) return preferred;
  return ids.find((id) => modelSupportsLayer(available[id], layer)) ?? ids[0] ?? preferred;
}

/** The models a picker offers for a layer: the available ones that support it, in display order. */
export function modelsForLayer(available: Partial<Record<ModelId, { layers?: readonly string[] }>>, layer: LayerId): ModelId[] {
  return MODEL_ORDER.filter((id) => modelSupportsLayer(available[id], layer));
}
