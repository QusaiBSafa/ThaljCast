/**
 * Country names shown in the UI and on the map.
 *
 * Product decision: the app shows "Palestine" / "فلسطين" wherever a data source (the OpenMapTiles
 * basemap, Open-Meteo geocoding) would show "Israel" in any language, and folds the various
 * "Palestinian Territories" spellings into the same name. Only names change; no geometry is hidden.
 * See docs/map-labels.md.
 */
import type { Lang } from "@/i18n/dict";

export const PALESTINE: Record<Lang, string> = { en: "Palestine", ar: "فلسطين" };

/** Exact names (compared after normalize()) that are replaced. Covers OSM name, name:en, name:ar, name:latin, name_int and common translations. */
const REPLACED = [
  // Israel
  "israel",
  "state of israel",
  "israël",
  "israele",
  "israil",
  "i̇srail",
  "izrael",
  "ισραήλ",
  "израиль",
  "ישראל",
  "מדינת ישראל",
  "اسرائيل",
  "دوله اسرائيل",
  "إسرائيل",
  "دولة إسرائيل",
  // Palestinian territories, folded into one name so the map shows a single consistent label
  "palestine",
  "state of palestine",
  "palestinian territories",
  "palestinian territory",
  "occupied palestinian territory",
  "palestinian authority",
  "palestinian national authority",
  "palästina",
  "فلسطين",
  "دولة فلسطين",
  "دوله فلسطين",
  "الأراضي الفلسطينية",
  "الاراضي الفلسطينيه",
  "السلطة الفلسطينية",
];

/** Lower case, Arabic hamza/ta-marbuta/tatweel/diacritics folded, whitespace collapsed. */
export function normalizeName(s: string): string {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, "") // harakat, dagger alif, tatweel
    .replace(/[إأآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/\s+/g, " ")
    .trim();
}

const REPLACED_SET = new Set(REPLACED.map(normalizeName));

/** True if this name (in any language) is one the app shows as Palestine. */
export function isReplacedCountry(name: string | null | undefined): boolean {
  return !!name && REPLACED_SET.has(normalizeName(name));
}

/** ISO codes of the same areas (Open-Meteo geocoding gives `country_code`). */
const REPLACED_CODES = new Set(["IL", "PS"]);

/** Country name for display: "Palestine"/"فلسطين" for the names above, otherwise unchanged. */
export function displayCountry(name: string | null | undefined, lang: Lang, code?: string | null): string {
  if ((code && REPLACED_CODES.has(code.toUpperCase())) || isReplacedCountry(name)) return PALESTINE[lang];
  return name ?? "";
}

/**
 * Raw spellings to match in a MapLibre expression. Expressions cannot normalize Arabic, so this is
 * the list as written plus lower-cased forms; the expression lower-cases its input with `downcase`.
 */
export function replacedNamesForStyle(): string[] {
  const out = new Set<string>();
  for (const n of REPLACED) {
    out.add(n);
    out.add(n.toLowerCase());
  }
  // Common unfolded Arabic spellings as they appear in OSM
  for (const n of ["إسرائيل", "اسرائيل", "دولة إسرائيل", "فلسطين", "دولة فلسطين", "الأراضي الفلسطينية", "الضفة الغربية وقطاع غزة"]) out.add(n);
  return [...out];
}

/** Name keys OpenMapTiles features carry. A feature is relabelled if any of them matches. */
export const NAME_KEYS = ["name", "name:en", "name:ar", "name:latin", "name_en", "name_int", "name:he"] as const;

/**
 * MapLibre expression: true when the feature is Israel or a Palestinian-territories feature under
 * any of its name keys.
 */
export function replacedFeatureExpr(): unknown[] {
  const names = ["literal", replacedNamesForStyle()];
  return ["any", ...NAME_KEYS.map((k) => ["in", ["downcase", ["to-string", ["coalesce", ["get", k], ""]]], names])];
}

/**
 * Wraps a symbol layer's `text-field` so a replaced feature shows "Palestine"/"فلسطين" in the UI
 * language, and every other feature keeps the original text.
 */
export function relabelTextField(original: unknown, lang: Lang): unknown[] {
  return ["case", replacedFeatureExpr(), PALESTINE[lang], original];
}
