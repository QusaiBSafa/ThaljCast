/**
 * Google Analytics 4 helpers. Everything here is a no-op unless NEXT_PUBLIC_GA_ID is set at build
 * time (e.g. "G-XXXXXXXXXX") and the gtag script has loaded, so components can call these freely.
 * See docs/analytics.md.
 */

import type { ModelId } from "./models";

export const GA_ID = process.env.NEXT_PUBLIC_GA_ID?.trim() || "";

/** localStorage key holding the visitor's analytics choice: "granted" | "denied". */
export const CONSENT_KEY = "thaljcast.analyticsConsent";

type Gtag = (...args: unknown[]) => void;

function gtag(): Gtag | null {
  if (!GA_ID || typeof window === "undefined") return null;
  const g = (window as unknown as { gtag?: Gtag }).gtag;
  return typeof g === "function" ? g : null;
}

/** Sends a GA4 event. Parameter values must not contain personal data. */
export function track(name: string, params: Record<string, string | number | boolean | undefined> = {}): void {
  try {
    gtag()?.("event", name, params);
  } catch {
    // Analytics must never break the app
  }
}

/** Records the visitor's choice (from a consent prompt) and applies it to the current page. */
export function setAnalyticsConsent(granted: boolean): void {
  if (!GA_ID || typeof window === "undefined") return;
  try {
    localStorage.setItem(CONSENT_KEY, granted ? "granted" : "denied");
  } catch {}
  gtag()?.("consent", "update", { analytics_storage: granted ? "granted" : "denied" });
}

/** The stored choice, or null if the visitor has not chosen yet. */
export function getAnalyticsConsent(): "granted" | "denied" | null {
  if (typeof window === "undefined") return null;
  try {
    const v = localStorage.getItem(CONSENT_KEY);
    return v === "granted" || v === "denied" ? v : null;
  } catch {
    return null;
  }
}

// ---- Custom events (names are snake_case, under GA4's 40-character limit) ----

/** Snow/rain layer switched. */
export const trackLayerSwitch = (layer: "snow" | "rain") => track("layer_switch", { layer });

/** Weather model switched. */
export const trackModelSwitch = (model: ModelId) => track("model_switch", { model });

/** Total vs. per-step mode switched. */
export const trackModeSwitch = (mode: "step" | "total") => track("mode_switch", { mode });

/** An area was drawn and summarized. Size is rounded so no exact shape is recorded. */
export const trackAreaDrawn = (kind: string, areaKm2: number) =>
  track("area_drawn", { shape: kind, area_km2: Math.round(areaKm2 / 10) * 10 });

/** A point forecast popup was opened. Coordinates are NOT sent; only whether it came from search. */
export const trackPointOpened = (source: "tap" | "search" | "location") => track("point_opened", { source });

/** Interface language changed. */
export const trackLanguageChange = (from: string, to: string) => track("language_change", { from, to });

/** A search for a place was submitted. The query text is NOT sent. */
export const trackSearch = (results: number) => track("place_search", { results });
