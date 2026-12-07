"use client";

import { fmtNum } from "@/lib/format";
import { t, type Lang } from "@/i18n/dict";
import { colors, thresholds, type Layer, type Mode, type Theme } from "@/overlay/palette";

interface Props {
  lang: Lang;
  layer: Layer;
  mode: Mode;
  theme: Theme;
  stepHours: number;
  uncertain: boolean;
}

export default function Legend({ lang, layer, mode, theme, stepHours, uncertain }: Props) {
  const th = thresholds(layer, mode);
  const cols = colors(layer, theme);
  const title =
    mode === "total"
      ? t(lang, layer === "snow" ? "legend.snow.total" : "legend.rain.total")
      : t(lang, layer === "snow" ? "legend.snow.step" : "legend.rain.step", { h: stepHours });
  return (
    <section className="legend panel" aria-label={title}>
      <div className="legend-title">{title}</div>
      <ol className="legend-strip">
        {th.map((v, i) => (
          <li key={v} className={uncertain && i !== 1 && i !== 3 ? "dim" : ""}>
            <span className="swatch" style={{ background: cols[i] }} />
            <bdi className="tick">{i === 0 ? `≥${fmtNum(lang, v)}` : fmtNum(lang, v)}</bdi>
          </li>
        ))}
      </ol>
    </section>
  );
}
