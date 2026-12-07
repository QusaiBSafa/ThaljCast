"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Map as MapLibreMap } from "maplibre-gl";
import { t, type Lang } from "@/i18n/dict";
import { thin, type Shape, type ShapeKind } from "@/lib/shapes";

type Pt = [number, number];

interface Props {
  map: MapLibreMap | null;
  lang: Lang;
  tool: ShapeKind | null;
  shapes: Shape[];
  selectedId: string | null;
  /** Called whenever a drawing gesture happens, so the parent can ignore the click that follows it. */
  onGesture: () => void;
  onComplete: (kind: ShapeKind, ring: [number, number][]) => void;
  onCancel: () => void;
  onSelect: (id: string) => void;
}

const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const pathOf = (pts: Pt[], close: boolean) => (pts.length ? "M" + pts.map((p) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join("L") + (close ? "Z" : "") : "");

export default function DrawLayer({ map, lang, tool, shapes, selectedId, onGesture, onComplete, onCancel, onSelect }: Props) {
  const [, setTick] = useState(0);
  const [draft, setDraft] = useState<Pt[]>([]);
  const [cursor, setCursor] = useState<Pt | null>(null);
  const draftRef = useRef<Pt[]>([]);
  const dragging = useRef(false);

  const setDraftBoth = useCallback((pts: Pt[]) => {
    draftRef.current = pts;
    setDraft(pts);
  }, []);

  // Re-project shapes whenever the map moves
  useEffect(() => {
    if (!map) return;
    let raf = 0;
    const bump = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => setTick((n) => n + 1));
    };
    map.on("move", bump);
    map.on("resize", bump);
    bump();
    return () => {
      cancelAnimationFrame(raf);
      map.off("move", bump);
      map.off("resize", bump);
    };
  }, [map]);

  const finish = useCallback(
    (kind: ShapeKind, pts: Pt[], cur: Pt | null) => {
      if (!map) return;
      let ring: [number, number][] = [];
      if (kind === "circle") {
        if (!cur || pts.length < 1) return;
        const r = dist(pts[0], cur);
        if (r < 8) return;
        for (let k = 0; k < 64; k++) {
          const a = (k / 64) * Math.PI * 2;
          const ll = map.unproject([pts[0][0] + r * Math.cos(a), pts[0][1] + r * Math.sin(a)]);
          ring.push([ll.lng, ll.lat]);
        }
      } else {
        const use = kind === "free" ? thin(pts, 48) : pts;
        if (use.length < 3) return;
        ring = use.map((p) => {
          const ll = map.unproject(p);
          return [ll.lng, ll.lat] as [number, number];
        });
      }
      onGesture();
      setDraftBoth([]);
      setCursor(null);
      onComplete(kind, ring);
    },
    [map, onComplete, setDraftBoth, onGesture],
  );

  // Gesture handling while a tool is active
  useEffect(() => {
    if (!map || !tool) return;
    const el = map.getCanvasContainer();
    const prevTouch = el.style.touchAction;
    el.style.touchAction = "none";
    el.style.cursor = "crosshair";
    map.dragPan.disable();
    map.doubleClickZoom.disable();

    const pos = (e: PointerEvent): Pt => {
      const r = el.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    const down = (e: PointerEvent) => {
      if (!e.isPrimary || e.button > 0) return;
      const p = pos(e);
      onGesture();
      if (tool === "poly") {
        const pts = draftRef.current;
        if (pts.length >= 3 && dist(p, pts[0]) < 14) finish("poly", pts, null);
        else setDraftBoth([...pts, p]);
        return;
      }
      dragging.current = true;
      el.setPointerCapture(e.pointerId);
      setDraftBoth([p]);
      setCursor(p);
    };
    const move = (e: PointerEvent) => {
      if (!e.isPrimary) return;
      const p = pos(e);
      if (tool === "poly") return setCursor(p);
      if (!dragging.current) return;
      setCursor(p);
      if (tool === "free") {
        const pts = draftRef.current;
        if (pts.length && dist(pts[pts.length - 1], p) > 4) setDraftBoth([...pts, p]);
      }
    };
    const up = (e: PointerEvent) => {
      if (!e.isPrimary || !dragging.current) return;
      dragging.current = false;
      const p = pos(e);
      onGesture();
      if (tool === "free") finish("free", draftRef.current, p);
      else if (tool === "circle") finish("circle", draftRef.current, p);
    };
    const dbl = (e: MouseEvent) => {
      if (tool === "poly" && draftRef.current.length >= 3) {
        e.preventDefault();
        // The two clicks of a double-click each added a point; drop the duplicate
        const pts = draftRef.current.slice(0, -1);
        finish("poly", pts.length >= 3 ? pts : draftRef.current, null);
      }
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDraftBoth([]);
        onCancel();
      }
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("dblclick", dbl);
    window.addEventListener("keydown", key);
    return () => {
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("dblclick", dbl);
      window.removeEventListener("keydown", key);
      el.style.touchAction = prevTouch;
      el.style.cursor = "";
      map.dragPan.enable();
      map.doubleClickZoom.enable();
      dragging.current = false;
      setDraftBoth([]);
      setCursor(null);
    };
  }, [map, tool, finish, onCancel, setDraftBoth, onGesture]);

  const project = (ring: [number, number][]): Pt[] =>
    map ? ring.map((c) => { const p = map.project(c); return [p.x, p.y] as Pt; }) : [];

  const polyDone = tool === "poly" && draft.length >= 3;
  return (
    <>
      <svg className="draw-svg" aria-hidden="true">
        {shapes.map((s, i) => (
          <path
            key={s.id}
            d={pathOf(project(s.ring), true)}
            className={`shape${s.id === selectedId ? " selected" : ""}`}
            onClick={() => onSelect(s.id)}
          >
            <title>{t(lang, "area.title", { n: i + 1 })}</title>
          </path>
        ))}
        {tool === "circle" && draft[0] && cursor && <circle className="draft" cx={draft[0][0]} cy={draft[0][1]} r={dist(draft[0], cursor)} />}
        {tool === "free" && draft.length > 1 && <path className="draft" d={pathOf(draft, false)} />}
        {tool === "poly" && draft.length > 0 && (
          <>
            <path className="draft" d={pathOf(cursor ? [...draft, cursor] : draft, false)} />
            <circle className="vertex first" cx={draft[0][0]} cy={draft[0][1]} r={6} />
          </>
        )}
      </svg>
      {tool && (
        <div className="draw-hint" role="status">
          <span>{t(lang, `draw.hint.${tool}` as "draw.hint.free")}</span>
          {polyDone && (
            <button className="btn small primary" onClick={() => finish("poly", draft, null)}>
              {t(lang, "draw.done")}
            </button>
          )}
          <button className="btn small" onClick={onCancel}>
            {t(lang, "draw.cancel")}
          </button>
        </div>
      )}
    </>
  );
}
