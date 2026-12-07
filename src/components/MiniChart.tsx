import { dayKey, fmtDayShort, fmtTime } from "@/lib/format";
import type { Lang } from "@/i18n/dict";

interface Bar {
  ms: number;
  v: number;
  dim?: boolean;
}

interface Props {
  lang: Lang;
  bars: Bar[];
  /** Highlight the bar at this time. */
  activeMs?: number;
  height?: number;
  label: string;
}

interface Tick {
  /** Bar index the tick sits at (its left edge in LTR). */
  at: number;
  /** Centre the label on the bar (short spans) or start it at the boundary (day starts). */
  centred: boolean;
  text: string;
}

/**
 * Axis labels. Up to 30 hours: the time of the first, middle and last bar. Longer spans: the start
 * of each day ("Tue 8"), thinned so labels never collide. Bars are equal width, so ticks are placed
 * by bar index, which stays right when the step changes from 3 to 6 hours.
 */
export function chartTicks(lang: Lang, bars: Bar[], width = 300): Tick[] {
  if (!bars.length) return [];
  const span = bars[bars.length - 1].ms - bars[0].ms;
  if (span <= 30 * 3600e3) {
    const idx = [0, Math.floor(bars.length / 2), bars.length - 1].filter((i, k, a) => a.indexOf(i) === k);
    return idx.map((i) => ({ at: i, centred: true, text: fmtTime(lang, bars[i].ms) }));
  }
  // A bar's value is the amount in the window ending at bar.ms, so it belongs to the day of (ms - 1).
  const starts: number[] = [];
  let prev = "";
  bars.forEach((b, i) => {
    const k = dayKey(b.ms - 1);
    if (k !== prev) starts.push(i);
    prev = k;
  });
  const bw = width / bars.length;
  const minGap = lang === "ar" ? 64 : 44;
  const out: Tick[] = [];
  let lastX = -Infinity;
  for (const i of starts) {
    const x = i * bw;
    if (x - lastX < minGap || x > width - minGap / 2) continue;
    const d = fmtDayShort(lang, bars[i].ms - 1);
    out.push({ at: i, centred: false, text: `${d.weekday} ${d.day}` });
    lastX = x;
  }
  return out;
}

/**
 * Tiny bar chart. Values are never colour-only: the parent shows numbers beside it.
 * In Arabic, time runs right to left, like the scrubber (docs/design.md section 6).
 */
export default function MiniChart({ lang, bars, activeMs, height = 64, label }: Props) {
  const W = 300;
  const rtl = lang === "ar";
  const max = Math.max(0.5, ...bars.map((b) => b.v));
  const bw = W / Math.max(1, bars.length);
  const xOf = (i: number, w = 0) => (rtl ? W - i * bw - w : i * bw);
  const ticks = chartTicks(lang, bars, W);
  return (
    <svg className="mini-chart" viewBox={`0 0 ${W} ${height + 16}`} role="img" aria-label={label}>
      {bars.map((b, i) => {
        const h = b.v > 0 ? Math.max(2, (b.v / max) * height) : 0;
        return (
          <rect
            key={b.ms}
            x={xOf(i, bw) + 1}
            y={height - h}
            width={Math.max(1, bw - 2)}
            height={h}
            rx={1.5}
            className={`bar${b.ms === activeMs ? " active" : ""}${b.dim ? " dim" : ""}`}
          />
        );
      })}
      <line x1={0} x2={W} y1={height + 0.5} y2={height + 0.5} className="axis" />
      {ticks.map((tk) => {
        if (tk.centred) {
          const x = Math.min(W - 14, Math.max(14, xOf(tk.at, bw) + bw / 2));
          return (
            <text key={tk.at} x={x} y={height + 13} textAnchor="middle" className="tick-label">
              {tk.text}
            </text>
          );
        }
        const x = xOf(tk.at);
        return (
          <g key={tk.at}>
            <line x1={x} x2={x} y1={height - 2} y2={height + 4} className="axis" />
            <text x={rtl ? x - 3 : x + 3} y={height + 13} textAnchor="start" direction={rtl ? "rtl" : "ltr"} className="tick-label">
              {tk.text}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
