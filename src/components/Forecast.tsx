"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Map as MapLibreMap } from "maplibre-gl";
import { summarizeArea } from "@/data/area";
import type { Place } from "@/data/point";
import { buildStores } from "@/data/store";
import { dayKey, fmtAgo, fmtDayLong } from "@/lib/format";
import { attributionInfo, mapAttribution } from "@/lib/attribution";
import { isManifest, type Manifest } from "@/lib/manifest";
import { isModelId, MODEL_ORDER, MODELS, modelSupportsLayer, pickActiveModel, type ModelId } from "@/lib/models";
import { trackAreaDrawn, trackLayerSwitch, trackModeSwitch, trackModelSwitch, trackPointOpened } from "@/lib/analytics";
import { ringAreaKm2 } from "@/lib/grid";
import { loadShapes, MAX_SHAPES, saveShapes, type Shape, type ShapeKind } from "@/lib/shapes";
import { localeTag, t, type Lang } from "@/i18n/dict";
import { colors, thresholds, type Layer, type Mode, type Theme } from "@/overlay/palette";
import { FieldRenderer } from "@/overlay/render";
import { overlayData } from "@/overlay/vectorLayer";
import About from "./About";
import AreaSummary from "./AreaSummary";
import DrawLayer from "./DrawLayer";
import Legend from "./Legend";
import PointPopup from "./PointPopup";
import Timeline, { type DayInfo } from "./Timeline";
import TopBar, { type FreshItem, type Freshness } from "./TopBar";
import type { FlyTarget, OverlayInput } from "./MapView";

const MapView = dynamic(() => import("./MapView"), { ssr: false });

const DEFAULT_VIEW = { lng: 35.3, lat: 32.0, zoom: 6.3 };
const FAR_HOURS = 168;

interface Props {
  lang: Lang;
  initialManifest: Manifest | null;
}

interface Point {
  lat: number;
  lng: number;
  label?: string;
}

interface Boot {
  now: number;
  theme: Theme;
  layer: Layer;
  model: ModelId;
  selMs: number | null;
  view: { lng: number; lat: number; zoom: number };
  shapes: Shape[];
}

/** Reads the URL and saved preferences once, in the browser. */
function readBoot(): Boot {
  const q = new URLSearchParams(window.location.search);
  let theme: Theme = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  try {
    const saved = localStorage.getItem("thaljcast.theme");
    if (saved === "dark" || saved === "light") theme = saved;
  } catch {}
  const tms = Date.parse(q.get("t") ?? "");
  const c = (q.get("c") ?? "").split(",").map(Number);
  const z = Number(q.get("z"));
  return {
    now: Date.now(),
    theme,
    layer: q.get("l") === "rain" ? "rain" : "snow",
    model: ((m) => (isModelId(m) ? m : "ecmwf"))(q.get("m")),
    selMs: Number.isFinite(tms) ? tms : null,
    view: {
      lng: c.length === 2 && Number.isFinite(c[0]) && Math.abs(c[0]) <= 180 ? c[0] : DEFAULT_VIEW.lng,
      lat: c.length === 2 && Number.isFinite(c[1]) && Math.abs(c[1]) <= 90 ? c[1] : DEFAULT_VIEW.lat,
      zoom: Number.isFinite(z) && z >= 4.5 && z <= 12 ? z : window.innerWidth < 700 ? 5.7 : DEFAULT_VIEW.zoom,
    },
    shapes: loadShapes(),
  };
}

async function fetchManifest(): Promise<Manifest | null> {
  try {
    const r = await fetch("/api/manifest");
    if (!r.ok) return null;
    const j: unknown = await r.json();
    return isManifest(j) ? j : null;
  } catch {
    return null;
  }
}

const noSubscribe = () => () => {};

/** Renders a placeholder on the server and during hydration, then the app, which reads browser-only state. */
export default function Forecast(props: Props) {
  const isClient = useSyncExternalStore(noSubscribe, () => true, () => false);
  if (!isClient) {
    return (
      <div className="boot" role="status">
        <strong>{t(props.lang, "app.name")}</strong>
        <span>{t(props.lang, "loading")}</span>
      </div>
    );
  }
  return <ForecastApp {...props} />;
}

function ForecastApp({ lang, initialManifest }: Props) {
  const [boot] = useState(readBoot);
  const [loadedAt] = useState(boot.now);
  const [nowMs, setNowMs] = useState(boot.now);
  const [manifest, setManifest] = useState<Manifest | null>(initialManifest);
  const [, setVer] = useState(0); // bumped when data arrives, to re-render
  const [loadFailed, setLoadFailed] = useState(false);

  const [theme, setTheme] = useState<Theme>(boot.theme);
  const [layer, setLayer] = useState<Layer>(boot.layer);
  const [model, setModel] = useState<ModelId>(boot.model);
  const [mode, setMode] = useState<Mode>("step");
  const [selMs, setSelMs] = useState<number | null>(boot.selMs);
  const [playing, setPlaying] = useState(false);
  const [view, setView] = useState(boot.view);
  const [initialView] = useState(boot.view);

  const [map, setMap] = useState<MapLibreMap | null>(null);
  const [flyTo, setFlyTo] = useState<FlyTarget | null>(null);
  const flyId = useRef(0);
  const [point, setPoint] = useState<Point | null>(null);
  const [tool, setTool] = useState<ShapeKind | null>(null);
  const [shapes, setShapes] = useState<Shape[]>(boot.shapes);
  const [selShape, setSelShape] = useState<string | null>(null);
  const [areaWindow, setAreaWindow] = useState<"day" | "all">("day");
  const [showAbout, setShowAbout] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const suppressClickUntil = useRef(0);
  const markGesture = useCallback(() => {
    suppressClickUntil.current = Date.now() + 500;
  }, []);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("thaljcast.theme", theme);
    } catch {}
  }, [theme]);

  useEffect(() => {
    saveShapes(shapes);
  }, [shapes]);

  // ---- Manifest: fetch if the server had none, and poll for newer runs ----
  const applyManifest = useCallback((m: Manifest | null) => {
    if (!m) return false;
    setManifest((old) => (old && old.generatedAt === m.generatedAt ? old : m));
    return true;
  }, []);

  useEffect(() => {
    if (!manifest) void fetchManifest().then((m) => setLoadFailed(!applyManifest(m)));
    const id = setInterval(() => void fetchManifest().then(applyManifest), 10 * 60_000);
    return () => clearInterval(id);
  }, [manifest, applyManifest]);

  // ---- Data stores and chunk loading ----
  const stores = useMemo(() => (manifest ? buildStores(manifest, loadedAt) : {}), [manifest, loadedAt]);
  const models = useMemo(() => MODEL_ORDER.filter((id) => stores[id]), [stores]);
  // `model` is the preference; a model without data for the layer on screen (no snowfall field) steps aside until the layer changes back
  const activeModel: ModelId = pickActiveModel(model, manifest?.models ?? {}, layer);
  const store = stores[activeModel] ?? null;

  const loadAll = useCallback(() => {
    for (const s of Object.values(stores)) {
      if (!s) continue;
      s.load(0)
        .then(() => {
          if (s.id === activeModel) setLoadFailed(false);
          setVer((v) => v + 1);
        })
        .catch(() => {
          if (s.id === activeModel) setLoadFailed(true);
        })
        .then(() => Promise.all(s.info.chunks.slice(1).map((_, i) => s.load(i + 1).catch(() => undefined))))
        .then(() => setVer((v) => v + 1));
    }
  }, [stores, activeModel]);
  useEffect(loadAll, [loadAll]);

  // Which chunks are decoded. Changes whenever data arrives (the `setVer` bump re-renders), so memos below recompute.
  const loadedKey = store ? store.info.chunks.map((_, i) => (store.isLoaded(i) ? "1" : "0")).join("") : "";
  const ready = loadedKey.startsWith("1");
  const startIdx = useMemo(() => {
    if (!store) return 0;
    const i = store.steps.findIndex((s) => s.ms >= nowMs);
    return i < 0 ? Math.max(0, store.steps.length - 1) : i;
  }, [store, nowMs]);

  // Until the user picks a time: the next step with precipitation, else the first step
  const autoMs = useMemo(() => {
    if (!store || !loadedKey.startsWith("1")) return null;
    const th = thresholds(layer, "step")[0];
    // Prefer the first clearly visible event; settle for any precipitation
    for (const factor of [4, 1]) {
      for (let i = startIdx; i < store.steps.length; i++) {
        if (store.maxOf(i, layer) >= th * factor) return store.steps[i].ms;
      }
    }
    return store.steps[startIdx]?.ms ?? null;
  }, [store, loadedKey, startIdx, layer]);

  const stepIdx = store && ready ? Math.max(startIdx, store.nearestStep(selMs ?? autoMs ?? nowMs)) : 0;
  const step = store?.steps[stepIdx];

  // ---- Days for the timeline ----
  const days: DayInfo[] = useMemo(() => {
    if (!store || !loadedKey) return [];
    const out: DayInfo[] = [];
    for (let i = startIdx; i < store.steps.length; i++) {
      const s = store.steps[i];
      const key = dayKey(s.ms);
      let d = out[out.length - 1];
      if (!d || d.key !== key) {
        d = { key, ms: s.ms, stepIdxs: [], far: s.hour - s.stepHours >= FAR_HOURS, max: 0 };
        out.push(d);
      }
      d.stepIdxs.push(i);
      d.max = Math.max(d.max, store.maxOf(i, layer));
    }
    return out;
  }, [store, loadedKey, startIdx, layer]);

  // ---- Overlay image ----
  const fineGrid = store?.fineGrid ?? null;
  // Vector contours by default; ?overlay=raster selects the raster fallback (also used if contouring fails)
  const [rasterOnly] = useState(() => new URLSearchParams(window.location.search).get("overlay") === "raster");
  const renderer = useMemo(
    () => (fineGrid && rasterOnly ? new FieldRenderer(fineGrid, window.innerWidth < 700 ? 560 : 800) : null),
    [fineGrid, rasterOnly],
  );
  const field = useMemo(() => {
    if (!store || !loadedKey.startsWith("1")) return null;
    return mode === "step" ? store.layerValues(stepIdx, layer) : store.total(stepIdx, layer, startIdx);
  }, [store, loadedKey, stepIdx, layer, mode, startIdx]);
  const uncertain = !!step && mode === "step" && step.hour - step.stepHours >= FAR_HOURS;
  const overlay: OverlayInput | null = useMemo(() => {
    if (!fineGrid || !field) return null;
    const style = {
      thresholds: thresholds(layer, mode),
      colors: colors(layer, theme),
      alpha: theme === "dark" ? 0.85 : 0.78,
      uncertain,
    };
    if (!rasterOnly) {
      try {
        return { kind: "vector", data: overlayData(field, fineGrid, style), colors: style.colors };
      } catch (e) {
        console.warn("contour overlay failed, using raster", e);
      }
    }
    const r = renderer ?? new FieldRenderer(fineGrid, window.innerWidth < 700 ? 560 : 800);
    return { kind: "raster", image: r.render(field, style), coordinates: r.coordinates };
  }, [fineGrid, field, layer, mode, theme, uncertain, rasterOnly, renderer]);

  // ---- Playback ----
  useEffect(() => {
    if (!playing || !store) return;
    const id = setInterval(() => {
      setSelMs((cur) => {
        const i = store.nearestStep(cur ?? Date.now());
        return store.steps[i + 1 >= store.steps.length ? startIdx : i + 1].ms;
      });
    }, 350);
    return () => clearInterval(id);
  }, [playing, store, startIdx]);

  // ---- Layout: panels above the timeline follow its real height (it wraps differently per language and width) ----
  const appRef = useRef<HTMLDivElement>(null);
  const timelineReady = !!(store && ready && step);
  useLayoutEffect(() => {
    const app = appRef.current;
    if (!app) return;
    const measure = () => {
      const tl = app.querySelector<HTMLElement>(".timeline");
      if (!tl) return;
      const a = app.getBoundingClientRect();
      // --tl-h: distance from the app's bottom edge to the timeline's top, minus the timeline's own 12 px inset
      const h = Math.round(a.bottom - tl.getBoundingClientRect().top - 12);
      if (h > 0) app.style.setProperty("--tl-h", `${h}px`);
      // --top-h: bottom of the top bar and banners, so sheets never slide under them
      const top = app.querySelector<HTMLElement>(".top-stack");
      if (top) app.style.setProperty("--top-h", `${Math.round(top.getBoundingClientRect().bottom - a.top)}px`);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(app);
    for (const el of app.querySelectorAll(".timeline, .top-stack")) ro.observe(el);
    return () => ro.disconnect();
  }, [timelineReady]);

  // ---- URL state ----
  useEffect(() => {
    const id = setTimeout(() => {
      const q = new URLSearchParams();
      q.set("l", layer);
      q.set("m", activeModel);
      if (step) q.set("t", new Date(step.ms).toISOString().slice(0, 16) + "Z");
      q.set("z", view.zoom.toFixed(1));
      q.set("c", `${view.lng.toFixed(2)},${view.lat.toFixed(2)}`);
      window.history.replaceState(null, "", `?${q.toString()}`);
    }, 400);
    return () => clearTimeout(id);
  }, [layer, activeModel, step, view]);

  // ---- Actions ----
  const fly = useCallback((lng: number, lat: number, zoom?: number) => {
    setFlyTo({ id: ++flyId.current, lng, lat, zoom });
  }, []);

  const onClickPoint = useCallback(
    (lng: number, lat: number) => {
      if (tool || Date.now() < suppressClickUntil.current) return;
      setSelShape(null);
      setPoint({ lat, lng });
      trackPointOpened("tap");
    },
    [tool],
  );

  const onPlace = useCallback(
    (p: Place) => {
      setSelShape(null);
      setPoint({ lat: p.lat, lng: p.lng, label: p.name });
      trackPointOpened("search");
      fly(p.lng, p.lat, 9);
    },
    [fly],
  );

  const locate = () => {
    if (!navigator.geolocation) return setToast(t(lang, "my.denied"));
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setSelShape(null);
        setPoint({ lat: pos.coords.latitude, lng: pos.coords.longitude, label: t(lang, "my.location") });
        trackPointOpened("location");
        fly(pos.coords.longitude, pos.coords.latitude, 9);
      },
      () => setToast(t(lang, "my.denied")),
      { maximumAge: 600_000, timeout: 10_000 },
    );
  };

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(id);
  }, [toast]);

  const startTool = (k: ShapeKind) => {
    if (shapes.length >= MAX_SHAPES) return setToast(t(lang, "draw.max"));
    setPoint(null);
    setSelShape(null);
    setPlaying(false);
    setTool((cur) => (cur === k ? null : k));
  };

  const onDrawn = useCallback((kind: ShapeKind, ring: [number, number][]) => {
    const s: Shape = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, kind, ring };
    setShapes((all) => [...all, s].slice(0, MAX_SHAPES));
    setSelShape(s.id);
    setTool(null);
    trackAreaDrawn(kind, ringAreaKm2(ring));
  }, []);
  const cancelTool = useCallback(() => setTool(null), []);

  // ---- Area summary ----
  const selIndex = shapes.findIndex((s) => s.id === selShape);
  const dayEndIdx = useMemo(() => {
    if (!store || !step) return 0;
    const k = dayKey(step.ms);
    let last = stepIdx;
    for (let i = stepIdx; i < store.steps.length && dayKey(store.steps[i].ms) === k; i++) last = i;
    return last;
  }, [store, step, stepIdx]);
  const summary = useMemo(() => {
    if (!store || !loadedKey || selIndex < 0) return null;
    const to = areaWindow === "all" ? store.steps.length - 1 : dayEndIdx;
    return summarizeArea(store, shapes[selIndex].ring, layer, startIdx, Math.max(startIdx, to));
  }, [store, loadedKey, selIndex, shapes, layer, startIdx, areaWindow, dayEndIdx]);

  // ---- Derived UI state ----
  const demo = !!manifest?.demo;
  const attribution = useMemo(() => attributionInfo(manifest), [manifest]);
  const fresh: Freshness = useMemo(() => {
    if (demo || !manifest) return { kind: "demo", text: t(lang, "fresh.demo") };
    const fmt = new Intl.DateTimeFormat(localeTag(lang), { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    const items: FreshItem[] = [];
    for (const id of MODEL_ORDER) {
      const m = manifest.models[id];
      if (!m) continue;
      const availMs = Date.parse(m.availableAt);
      const age = nowMs - availMs;
      const run = `${m.run.slice(11, 13)}Z`;
      const kind = age > 18 * 3600e3 ? "red" : age > 9 * 3600e3 ? "amber" : "ok";
      const name = t(lang, MODELS[id].labelKey);
      items.push({
        model: id,
        kind,
        text: t(lang, "fresh.item", { model: name, run, ago: fmtAgo(lang, age) }),
        title: t(lang, "fresh.title", { model: name, run, when: fmt.format(availMs) }),
      });
    }
    if (!items.length) return { kind: "demo", text: t(lang, "fresh.demo") };
    const kind = items.some((i) => i.kind === "red") ? "red" : items.some((i) => i.kind === "amber") ? "amber" : "ok";
    return { kind, text: items[0].text, items };
  }, [demo, manifest, nowMs, lang]);

  const th0 = thresholds(layer, "step")[0];
  const noneHere = ready && mode === "step" && !!field && !playing && (() => { let m = 0; for (const v of field) if (v > m) m = v; return m < th0; })();
  const nextWet = useMemo(() => {
    if (!store || !ready || !noneHere) return -1;
    for (let i = stepIdx + 1; i < store.steps.length; i++) if (store.maxOf(i, layer) >= th0) return i;
    return -1;
  }, [store, ready, noneHere, stepIdx, layer, th0]);
  // The chosen time is past this model's last step (e.g. after switching from a longer model): the map shows the last step.
  const lastStep = store?.steps[store.steps.length - 1];
  const pastEnd = !!lastStep && ready && selMs !== null && selMs > lastStep.ms + lastStep.stepHours * 1800e3;
  const layerWord = t(lang, layer === "snow" ? "layer.snow" : "layer.rain");
  const farDayNo = days.findIndex((d) => d.key === (step ? dayKey(step.ms) : "")) + 1;
  const otherLang = lang === "ar" ? "en" : "ar";
  const langHref = `/${otherLang}${window.location.search}`;

  const failed = loadFailed;
  const sheetOpen = (!!point && !tool) || (selIndex >= 0 && !tool && !!step);
  return (
    <div ref={appRef} className="app" data-layer={layer} data-sheet={sheetOpen ? "" : undefined} data-testid="app">
      <MapView
        lang={lang}
        theme={theme}
        overlay={overlay}
        domain={manifest?.domain ?? { lat: [27.5, 37], lon: [32.5, 40] }}
        attribution={mapAttribution(attribution)}
        marker={point}
        flyTo={flyTo}
        initialView={initialView}
        onClickPoint={onClickPoint}
        onMap={setMap}
        onMoveEnd={setView}
      />
      <DrawLayer
        map={map}
        lang={lang}
        tool={tool}
        shapes={shapes}
        selectedId={selShape}
        onGesture={markGesture}
        onComplete={onDrawn}
        onCancel={cancelTool}
        onSelect={(id) => {
          setPoint(null);
          setSelShape(id);
        }}
      />
      <div className="top-stack">
      <TopBar
        lang={lang}
        langHref={langHref}
        layer={layer}
        onLayer={(l) => { setLayer(l); trackLayerSwitch(l); }}
        model={activeModel}
        models={models.length ? models : ["ecmwf", "gfs"]}
        supports={(m) => modelSupportsLayer(manifest?.models[m], layer)}
        onModel={(m) => { setModel(m); trackModelSwitch(m); }}
        fresh={fresh}
        theme={theme}
        onTheme={() => setTheme((x) => (x === "dark" ? "light" : "dark"))}
        onAbout={() => setShowAbout(true)}
        domain={manifest?.domain ?? { lat: [27.5, 37], lon: [32.5, 40] }}
        onPlace={onPlace}
      />

      <div className="banners">
        {demo && <div className="banner demo" role="note">{t(lang, "banner.demo")}</div>}
        {failed && (
          <div className="banner error" role="alert">
            {t(lang, "banner.error")}{" "}
            <button className="btn small" onClick={() => { if (!manifest) void fetchManifest().then((m) => setLoadFailed(!applyManifest(m))); else loadAll(); }}>
              {t(lang, "retry")}
            </button>
          </div>
        )}
        {uncertain && step && <div className="banner far" role="note">{t(lang, "banner.far", { n: farDayNo })}</div>}
        {pastEnd && lastStep && (
          <div className="banner far" role="note">
            {t(lang, "model.ends", { model: t(lang, MODELS[activeModel].labelKey), date: fmtDayLong(lang, lastStep.ms) })}
          </div>
        )}
        {noneHere && step && (
          <div className="banner empty" role="status">
            {nextWet >= 0 && store ? (
              <>
                {t(lang, "empty", { layer: layerWord, day: fmtDayLong(lang, step.ms) })}{" "}
                <button className="btn small primary" onClick={() => setSelMs(store.steps[nextWet].ms)}>
                  {t(lang, "empty.jump", { layer: layerWord })}
                </button>
              </>
            ) : (
              t(lang, "empty.none", { layer: layerWord })
            )}
          </div>
        )}
      </div>
      </div>

      <aside className="tools panel" aria-label={t(lang, "draw.title")}>
        {(["free", "circle", "poly"] as const).map((k) => (
          <button key={k} className={`tool${tool === k ? " on" : ""}`} onClick={() => startTool(k)} aria-pressed={tool === k} title={t(lang, `draw.${k}` as "draw.free")}>
            <span aria-hidden="true">{k === "free" ? "✎" : k === "circle" ? "◯" : "⬠"}</span>
            <span className="sr-only">{t(lang, `draw.${k}` as "draw.free")}</span>
          </button>
        ))}
        <button className="tool" onClick={locate} title={t(lang, "my.location")}>
          <span aria-hidden="true">⌖</span>
          <span className="sr-only">{t(lang, "my.location")}</span>
        </button>
        {shapes.map((s, i) => (
          <button key={s.id} className={`tool num${s.id === selShape ? " on" : ""}`} onClick={() => { setPoint(null); setSelShape(s.id); }} title={t(lang, "area.title", { n: i + 1 })}>
            {i + 1}
          </button>
        ))}
      </aside>

      {store && step && (
        <Legend lang={lang} layer={layer} mode={mode} theme={theme} stepHours={step.stepHours} uncertain={uncertain} />
      )}

      {point && !tool && (
        <PointPopup key={`${point.lat},${point.lng},${activeModel}`} lang={lang} point={point} layer={layer} model={activeModel} store={ready ? store : null} stepIdx={stepIdx} nowMs={nowMs} onClose={() => setPoint(null)} />
      )}
      {selIndex >= 0 && !tool && step && (
        <AreaSummary
          lang={lang}
          index={selIndex}
          result={summary}
          layer={layer}
          windowMode={areaWindow}
          endMs={store!.steps[dayEndIdx].ms}
          onWindow={setAreaWindow}
          onDelete={() => { setShapes((all) => all.filter((s) => s.id !== selShape)); setSelShape(null); }}
          onClose={() => setSelShape(null)}
        />
      )}

      {store && ready && step && days.length > 0 ? (
        <Timeline
          lang={lang}
          layer={layer}
          mode={mode}
          days={days}
          minValue={th0}
          selDayKey={dayKey(step.ms)}
          selStepIdx={stepIdx}
          stepMs={(i) => store.steps[i].ms}
          stepHours={step.stepHours}
          playing={playing}
          onDay={(key) => {
            const d = days.find((x) => x.key === key);
            if (!d) return;
            let best = d.stepIdxs[0];
            let bm = -1;
            for (const i of d.stepIdxs) {
              const m = store.maxOf(i, layer);
              if (m > bm) { bm = m; best = i; }
            }
            setSelMs(store.steps[best].ms);
          }}
          onStep={(i) => setSelMs(store.steps[i].ms)}
          onPlay={() => setPlaying((p) => !p)}
          onMode={(m) => { setMode(m); trackModeSwitch(m); }}
        />
      ) : (
        <div className="timeline panel loading" role="status">{t(lang, "loading")}</div>
      )}

      {toast && <div className="toast" role="status">{toast}</div>}
      {showAbout && <About lang={lang} demo={demo} attribution={attribution} onClose={() => setShowAbout(false)} />}
      <div className="sr-only" aria-live="polite">
        {!playing && step ? `${layerWord}, ${t(lang, MODELS[activeModel].labelKey)}, ${fmtDayLong(lang, step.ms)}` : ""}
      </div>
    </div>
  );
}
