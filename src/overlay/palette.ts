export type Layer = "snow" | "rain";
export type Mode = "step" | "total";
export type Theme = "light" | "dark";

/** Thresholds from docs/design.md section 5. Colours run cold blue to violet (snow) and teal to deep blue (rain). */
const THRESHOLDS: Record<Layer, Record<Mode, number[]>> = {
  snow: { step: [0.5, 1, 2, 4, 8, 15], total: [1, 2, 5, 10, 20, 40] },
  rain: { step: [0.5, 1, 2, 5, 10, 20], total: [1, 5, 10, 20, 40, 70] },
};

const COLORS: Record<Layer, Record<Theme, string[]>> = {
  snow: {
    light: ["#cfe8ff", "#9fd0ff", "#6aa8ff", "#5b7cf0", "#7a55d9", "#b13fc0"],
    dark: ["#bfe0ff", "#93c8ff", "#6aa8ff", "#7c8cff", "#a07cff", "#e27cf0"],
  },
  rain: {
    light: ["#bdf0d8", "#6fd6b4", "#2fbfa5", "#1f93b8", "#2a5fb0", "#2c2f8f"],
    dark: ["#bdf0d8", "#6fd6b4", "#2fbfa5", "#3aa6d0", "#4a82e0", "#6a6ae6"],
  },
};

export const CLASS_KEYS = ["dusting", "light", "moderate", "heavy", "veryHeavy", "extreme"] as const;

export function thresholds(layer: Layer, mode: Mode): number[] {
  return THRESHOLDS[layer][mode];
}

export function colors(layer: Layer, theme: Theme): string[] {
  return COLORS[layer][theme];
}

export function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export const ACCENT: Record<Layer, string> = { snow: "#7cc4ff", rain: "#2fbfa5" };
