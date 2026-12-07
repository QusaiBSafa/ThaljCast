"use client";

import type { AreaResult } from "@/data/area";
import { fmtDayLong, fmtDayShort, fmtNum, fmtTime } from "@/lib/format";
import { t, type Lang } from "@/i18n/dict";
import type { Layer } from "@/overlay/palette";
import MiniChart from "./MiniChart";

interface Props {
  lang: Lang;
  index: number;
  result: AreaResult | null;
  layer: Layer;
  windowMode: "day" | "all";
  endMs: number;
  onWindow: (w: "day" | "all") => void;
  onDelete: () => void;
  onClose: () => void;
}

export default function AreaSummary({ lang, index, result, layer, windowMode, endMs, onWindow, onDelete, onClose }: Props) {
  const unit = t(lang, layer === "snow" ? "unit.cm" : "unit.mm");
  return (
    <aside className="sheet panel area" aria-label={t(lang, "area.title", { n: index + 1 })}>
      <header className="sheet-head">
        <div>
          <h2>{t(lang, "area.title", { n: index + 1 })}</h2>
          {result && <p className="muted"><bdi>{t(lang, "area.size", { km: fmtNum(lang, Math.round(result.areaKm2), 0) })}</bdi></p>}
        </div>
        <button className="icon-btn" onClick={onClose} aria-label={t(lang, "area.close")}>
          ✕
        </button>
      </header>
      <div className="seg small" role="radiogroup">
        <button role="radio" aria-checked={windowMode === "day"} className={windowMode === "day" ? "on" : ""} onClick={() => onWindow("day")}>
          {t(lang, "area.until", { day: fmtDayLong(lang, endMs) })}
        </button>
        <button role="radio" aria-checked={windowMode === "all"} className={windowMode === "all" ? "on" : ""} onClick={() => onWindow("all")}>
          {t(lang, "area.all")}
        </button>
      </div>
      {!result ? (
        <p className="muted">{t(lang, "loading")}</p>
      ) : (
        <>
          <dl className="stats">
            <div>
              <dt>{t(lang, "area.total")}</dt>
              <dd><bdi>{fmtNum(lang, result.total)} {unit}</bdi></dd>
            </div>
            <div>
              <dt>{t(lang, "area.peak")}</dt>
              <dd>
                {result.peak ? (
                  <bdi>
                    {fmtNum(lang, result.peak.v)} {unit} · {fmtDayShort(lang, result.peak.ms).weekday} {fmtTime(lang, result.peak.ms)}
                  </bdi>
                ) : (
                  t(lang, "popup.none")
                )}
              </dd>
            </div>
            <div>
              <dt>{t(lang, "area.max")}</dt>
              <dd><bdi>{fmtNum(lang, result.maxCell)} {unit}</bdi></dd>
            </div>
          </dl>
          <MiniChart lang={lang} bars={result.series.map((s) => ({ ms: s.ms, v: s.v, dim: s.hour > 168 }))} label={t(lang, "area.total")} />
        </>
      )}
      <button className="btn danger" onClick={onDelete}>
        {t(lang, "area.delete")}
      </button>
    </aside>
  );
}
