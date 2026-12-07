import { fmtTime } from "@/lib/format";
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

/** Tiny bar chart. Values are never colour-only: the parent shows numbers beside it. */
export default function MiniChart({ lang, bars, activeMs, height = 64, label }: Props) {
  const W = 300;
  const max = Math.max(0.5, ...bars.map((b) => b.v));
  const bw = W / Math.max(1, bars.length);
  const idxLabels = [0, Math.floor(bars.length / 2), bars.length - 1].filter((i, k, a) => bars[i] && a.indexOf(i) === k);
  return (
    <svg className="mini-chart" viewBox={`0 0 ${W} ${height + 16}`} role="img" aria-label={label}>
      {bars.map((b, i) => {
        const h = b.v > 0 ? Math.max(2, (b.v / max) * height) : 0;
        return (
          <rect
            key={b.ms}
            x={i * bw + 1}
            y={height - h}
            width={Math.max(1, bw - 2)}
            height={h}
            rx={1.5}
            className={`bar${b.ms === activeMs ? " active" : ""}${b.dim ? " dim" : ""}`}
          />
        );
      })}
      <line x1={0} x2={W} y1={height + 0.5} y2={height + 0.5} className="axis" />
      {idxLabels.map((i) => (
        <text key={i} x={Math.min(W - 14, Math.max(14, i * bw + bw / 2))} y={height + 13} textAnchor="middle" className="tick-label">
          {fmtTime(lang, bars[i].ms)}
        </text>
      ))}
    </svg>
  );
}
