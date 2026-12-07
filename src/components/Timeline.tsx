"use client";

import { fmtDayLong, fmtDayShort, fmtTime } from "@/lib/format";
import { t, type Lang } from "@/i18n/dict";
import type { Layer, Mode } from "@/overlay/palette";

export interface DayInfo {
  key: string;
  /** Local-time ms of the first step in the day. */
  ms: number;
  stepIdxs: number[];
  /** Days that start at least 168 h into the run. */
  far: boolean;
  /** Largest value anywhere in the domain on this day, in the layer's step unit. 0 if none or not loaded. */
  max: number;
}

interface Props {
  lang: Lang;
  layer: Layer;
  mode: Mode;
  days: DayInfo[];
  /** Threshold that counts as "any precipitation" for the marker. */
  minValue: number;
  selDayKey: string;
  selStepIdx: number;
  stepMs: (idx: number) => number;
  stepHours: number;
  playing: boolean;
  onDay: (key: string) => void;
  onStep: (idx: number) => void;
  onPlay: () => void;
  onMode: (m: Mode) => void;
}

export default function Timeline(p: Props) {
  const day = p.days.find((d) => d.key === p.selDayKey) ?? p.days[0];
  const pos = Math.max(0, day.stepIdxs.indexOf(p.selStepIdx));
  const maxAll = Math.max(1e-6, ...p.days.map((d) => d.max));
  const firstFar = p.days.findIndex((d) => d.far);
  const ms = p.stepMs(p.selStepIdx);
  const valueText = `${fmtDayLong(p.lang, ms)}, ${fmtTime(p.lang, ms)}, ${t(p.lang, "time.step", { h: p.stepHours })}`;

  return (
    <section className="timeline panel" aria-label="Forecast time">
      <div className="chips" role="tablist">
        {p.days.map((d, i) => {
          const s = fmtDayShort(p.lang, d.ms);
          const has = d.max >= p.minValue;
          return (
            <span key={d.key} className="chip-wrap">
              {i === firstFar && <span className="far-label">{t(p.lang, "lessCertain")} ›</span>}
              <button
                role="tab"
                aria-selected={d.key === day.key}
                className={`chip${d.key === day.key ? " on" : ""}${d.far ? " far" : ""}`}
                onClick={() => p.onDay(d.key)}
                title={has ? t(p.lang, "day.snowMarker") : undefined}
              >
                <span className="chip-wd">{s.weekday}</span>
                <span className="chip-d">{s.day}</span>
                <span className="chip-bar" aria-hidden="true">
                  <i style={{ height: `${has ? Math.max(12, Math.round((d.max / maxAll) * 100)) : 0}%` }} />
                </span>
              </button>
            </span>
          );
        })}
      </div>
      <div className="scrub">
        <button className="icon-btn play" onClick={p.onPlay} aria-label={t(p.lang, p.playing ? "pause" : "play")}>
          {p.playing ? "❚❚" : "▶"}
        </button>
        <input
          type="range"
          min={0}
          max={Math.max(0, day.stepIdxs.length - 1)}
          step={1}
          value={pos}
          onChange={(e) => p.onStep(day.stepIdxs[Number(e.target.value)])}
          aria-label="Hour"
          aria-valuetext={valueText}
        />
        <div className="scrub-label">
          <strong>
            <bdi>{fmtTime(p.lang, ms)}</bdi>
          </strong>
          <span>{fmtDayLong(p.lang, ms)}</span>
          <small>{t(p.lang, "time.step", { h: p.stepHours })}</small>
        </div>
        <div className="seg" role="radiogroup" aria-label="Mode">
          {(["step", "total"] as const).map((m) => (
            <button key={m} role="radio" aria-checked={p.mode === m} className={p.mode === m ? "on" : ""} onClick={() => p.onMode(m)}>
              {t(p.lang, m === "step" ? "mode.step" : "mode.total")}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
