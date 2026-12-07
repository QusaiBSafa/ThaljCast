export type ShapeKind = "free" | "circle" | "poly";

export interface Shape {
  id: string;
  kind: ShapeKind;
  /** [lon, lat] ring, open (first point is not repeated). */
  ring: [number, number][];
}

export const MAX_SHAPES = 5;
const KEY = "thaljcast.shapes.v1";

export function loadShapes(): Shape[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (s): s is Shape =>
          !!s && typeof s.id === "string" && Array.isArray(s.ring) && s.ring.length >= 3 &&
          s.ring.every((p: unknown) => Array.isArray(p) && p.length === 2 && p.every((n) => Number.isFinite(n))),
      )
      .slice(0, MAX_SHAPES);
  } catch {
    return [];
  }
}

export function saveShapes(shapes: Shape[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(shapes));
  } catch {
    /* storage may be unavailable (private mode); shapes then last only for this visit */
  }
}

/** Keep at most `max` points, evenly spaced. */
export function thin<T>(pts: T[], max: number): T[] {
  if (pts.length <= max) return pts;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(pts[Math.round((i * (pts.length - 1)) / (max - 1))]);
  return out;
}
