"use client";

import { useEffect, useMemo, useState } from "react";
import { fetchPoint, type PointBucket, type PointForecast } from "@/data/point";
import type { ModelStore } from "@/data/store";
import { sampleMonotoneAt } from "@/overlay/interp";
import { fmtNum } from "@/lib/format";
import type { ModelId } from "@/lib/manifest";
import { t, type Lang } from "@/i18n/dict";
import type { Layer } from "@/overlay/palette";
import MiniChart from "./MiniChart";

interface Props {
  lang: Lang;
  point: { lat: number; lng: number; label?: string };
  layer: Layer;
  model: ModelId;
  store: ModelStore | null;
  stepIdx: number;
  nowMs: number;
  onClose: () => void;
}

type State = { status: "loading" } | { status: "ok"; data: PointForecast } | { status: "fallback" };

export default function PointPopup({ lang, point, layer, model, store, stepIdx, nowMs, onClose }: Props) {
  const [state, setState] = useState<State>({ status: "loading" });
  const unit = t(lang, layer === "snow" ? "unit.cm" : "unit.mm");

  useEffect(() => {
    const ac = new AbortController();
    fetchPoint(point.lat, point.lng, model, nowMs, ac.signal)
      .then((data) => setState({ status: "ok", data }))
      .catch(() => {
        if (!ac.signal.aborted) setState({ status: "fallback" });
      });
    return () => ac.abort();
    // The parent re-keys this component per point and model, so this runs once per mount; nowMs is
    // captured at that time on purpose (refetching every minute would waste the free API).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const bars = useMemo(() => {
    if (state.status === "ok") {
      return state.data.buckets.map((b: PointBucket) => ({ ms: b.ms, v: layer === "snow" ? b.snow : b.rain }));
    }
    if (state.status === "fallback" && store?.fineGrid) {
      const g = store.fineGrid;
      const out: { ms: number; v: number; dim?: boolean }[] = [];
      store.steps.forEach((s, i) => {
        if (s.ms < nowMs || s.ms > nowMs + 48 * 3600e3) return;
        const v = store.layerValues(i, layer);
        const x = v ? sampleMonotoneAt(v, g, point.lng, point.lat) : NaN;
        out.push({ ms: s.ms, v: Number.isFinite(x) ? x : 0 });
      });
      return out;
    }
    return [];
  }, [state, layer, store, point.lat, point.lng, nowMs]);

  const gridValue = useMemo(() => {
    const v = store?.layerValues(stepIdx, layer);
    if (!v || !store?.fineGrid) return null;
    const x = sampleMonotoneAt(v, store.fineGrid, point.lng, point.lat);
    return Number.isFinite(x) ? x : null;
  }, [store, stepIdx, layer, point.lat, point.lng]);

  const total = bars.reduce((s, b) => s + b.v, 0);
  const coords = `${fmtNum(lang, point.lat, 2)}°N ${fmtNum(lang, point.lng, 2)}°E`;
  const ok = state.status === "ok" ? state.data : null;

  return (
    <aside className="sheet panel popup" aria-label="Point forecast">
      <header className="sheet-head">
        <div>
          <h2>{point.label ?? coords}</h2>
          <p className="muted">
            {point.label ? <bdi>{coords}</bdi> : null}
            {ok?.elevation != null && (
              <>
                {point.label ? " · " : ""}
                {t(lang, "popup.elevation")} <bdi>{fmtNum(lang, ok.elevation, 0)} {t(lang, "unit.m")}</bdi>
              </>
            )}
          </p>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label={t(lang, "about.close")}>
          ✕
        </button>
      </header>
      {state.status === "loading" && <p className="muted">{t(lang, "popup.loading")}</p>}
      {state.status === "fallback" && <p className="note">{t(lang, "popup.fallback")}</p>}
      {ok?.snowLineM != null && <p className="chip-note">{t(lang, "popup.snowline", { m: fmtNum(lang, ok.snowLineM, 0) })}</p>}
      <dl className="stats">
        <div>
          <dt>{t(lang, "popup.model")}</dt>
          <dd>{gridValue === null ? "–" : <bdi>{fmtNum(lang, gridValue)} {unit}</bdi>}</dd>
        </div>
        <div>
          <dt>{t(lang, "popup.next48")}</dt>
          <dd>{total > 0 ? <bdi>{fmtNum(lang, total)} {unit}</bdi> : t(lang, "popup.none")}</dd>
        </div>
      </dl>
      {bars.length > 0 && <MiniChart lang={lang} bars={bars} label={t(lang, "popup.next48")} />}
    </aside>
  );
}
