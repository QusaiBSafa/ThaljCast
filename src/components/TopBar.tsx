"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { trackLanguageChange } from "@/lib/analytics";
import { searchPlaces, type Place } from "@/data/point";
import { MODELS, type ModelId } from "@/lib/models";
import { t, type Lang } from "@/i18n/dict";
import type { Layer, Theme } from "@/overlay/palette";

export interface FreshItem {
  model: ModelId;
  kind: "ok" | "amber" | "red";
  text: string;
  /** Full local date and time of the last update, for the tooltip. */
  title: string;
}

export interface Freshness {
  kind: "demo" | "ok" | "amber" | "red";
  /** Single-line text, used for demo data. */
  text: string;
  /** Last update of every model, shown stacked in the pill. */
  items?: FreshItem[];
}

interface Props {
  lang: Lang;
  langHref: string;
  layer: Layer;
  onLayer: (l: Layer) => void;
  model: ModelId;
  /** Every model in the manifest, in display order. */
  models: ModelId[];
  /** Whether a model can show the active layer. The others are hidden from the picker (never estimated). */
  supports: (m: ModelId) => boolean;
  onModel: (m: ModelId) => void;
  fresh: Freshness;
  theme: Theme;
  onTheme: () => void;
  onAbout: () => void;
  domain: { lat: [number, number]; lon: [number, number] };
  onPlace: (p: Place) => void;
}

/** Bottom sheet that lists the models (phone). One tap switches; hidden models are explained, not offered. */
function ModelSheet({ p, shown, onClose }: { p: Props; shown: ModelId[]; onClose: () => void }) {
  const { lang } = p;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("[aria-checked=true]")?.focus();
  }, []);
  const hidden = p.models.filter((m) => !shown.includes(m));
  const move = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") return onClose();
    const dir = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const rows = [...(ref.current?.querySelectorAll<HTMLElement>("[role=radio]") ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    rows[(at + dir + rows.length) % rows.length]?.focus();
  };
  return (
    <div className="model-sheet-wrap">
      <button className="model-sheet-backdrop" onClick={onClose} aria-label={t(lang, "about.close")} tabIndex={-1} />
      <div className="model-sheet panel" role="dialog" aria-modal="true" aria-label={t(lang, "model.pick")} ref={ref} onKeyDown={move}>
        <h2>{t(lang, "model.pick")}</h2>
        <div role="radiogroup" aria-label={t(lang, "model.pick")}>
          {shown.map((m) => {
            const item = p.fresh.items?.find((i) => i.model === m);
            return (
              <button
                key={m}
                role="radio"
                aria-checked={p.model === m}
                tabIndex={p.model === m ? 0 : -1}
                className={`model-row${p.model === m ? " on" : ""}`}
                onClick={() => {
                  p.onModel(m);
                  onClose();
                }}
              >
                <span className="model-row-name">
                  <strong>{t(lang, MODELS[m].labelKey)}</strong>
                  <small>{t(lang, MODELS[m].longKey)}</small>
                </span>
                {item && (
                  <span className={`model-row-fresh fresh-row ${item.kind}`} title={item.title}>
                    <i aria-hidden="true" />
                    {item.text.replace(`${t(lang, MODELS[m].labelKey)} `, "")}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {hidden.length > 0 && (
          <ul className="model-hidden" aria-label={t(lang, "model.noSnow")}>
            {hidden.map((m) => (
              <li key={m}>
                <strong>{t(lang, MODELS[m].labelKey)}</strong> · {t(lang, "model.rainOnly")}. {t(lang, "model.noSnow")}.
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export default function TopBar(p: Props) {
  const { lang } = p;
  const [q, setQ] = useState("");
  const [sheet, setSheet] = useState(false);
  const shownModels = p.models.filter((m) => p.supports(m));
  // Three or more models: phones get the picker pill instead of the segmented control (two models keep today's control)
  const manyModels = p.models.length > 2;
  const [results, setResults] = useState<Place[] | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return;
    const ac = new AbortController();
    const mine = ++seq.current;
    const id = setTimeout(() => {
      searchPlaces(term, lang, p.domain, ac.signal)
        .then((r) => mine === seq.current && setResults(r))
        .catch(() => mine === seq.current && !ac.signal.aborted && setResults([]));
    }, 300);
    return () => {
      clearTimeout(id);
      ac.abort();
    };
  }, [q, lang, p.domain]);

  const shown = q.trim().length >= 2 ? results : null;

  const pick = (pl: Place) => {
    setQ("");
    setResults(null);
    p.onPlace(pl);
  };

  return (
    <header className="topbar panel">
      <a className="brand" href={`/${lang}`} aria-label={t(lang, "app.name")}>
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
          <g stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" fill="none">
            <path d="M12 2v20M3.3 7l17.4 10M3.3 17L20.7 7" />
            <path d="M9.5 3.8L12 6l2.5-2.2M9.5 20.2L12 18l2.5 2.2M2.5 9.7L5.8 9l-.6-3.3M21.5 14.3L18.2 15l.6 3.3M2.5 14.3L5.8 15l-.6 3.3M21.5 9.7L18.2 9l.6-3.3" />
          </g>
        </svg>
        <span>{t(lang, "app.name")}</span>
      </a>
      <div className="search">
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && shown?.[0]) pick(shown[0]);
            if (e.key === "Escape") setResults(null);
          }}
          placeholder={t(lang, "search.placeholder")}
          aria-label={t(lang, "search.placeholder")}
          autoComplete="off"
        />
        {shown && (
          <ul className="results panel" role="listbox">
            {shown.length === 0 && <li className="muted">{t(lang, "search.none")}</li>}
            {shown.map((r) => (
              <li key={`${r.lat},${r.lng}`}>
                <button role="option" aria-selected="false" onClick={() => pick(r)}>
                  <strong>{r.name}</strong>
                  <small>{[r.detail, r.elevation != null ? `${r.elevation} ${t(lang, "unit.m")}` : ""].filter(Boolean).join(" · ")}</small>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="seg layer" role="radiogroup" aria-label="Layer">
        {(["snow", "rain"] as const).map((l) => (
          <button key={l} role="radio" aria-checked={p.layer === l} className={`${p.layer === l ? "on" : ""} l-${l}`} onClick={() => p.onLayer(l)}>
            {t(lang, l === "snow" ? "layer.snow" : "layer.rain")}
          </button>
        ))}
      </div>
      {/* Wide screens: segmented control. Phones (CSS, 720 px): one pill that opens a sheet with the same choices. */}
      <div className={`seg model-seg${manyModels ? " many" : ""}`} role="radiogroup" aria-label={t(lang, "model.pick")}>
        {shownModels.map((m) => (
          <button key={m} role="radio" aria-checked={p.model === m} className={p.model === m ? "on" : ""} onClick={() => p.onModel(m)} title={t(lang, MODELS[m].longKey)}>
            {t(lang, MODELS[m].labelKey)}
          </button>
        ))}
      </div>
      {manyModels ? (
        <button className="pill model-pill" onClick={() => setSheet(true)} aria-haspopup="dialog" aria-expanded={sheet} aria-label={`${t(lang, "model.pick")}: ${t(lang, MODELS[p.model].labelKey)}`}>
          {t(lang, MODELS[p.model].labelKey)} <span aria-hidden="true">▾</span>
        </button>
      ) : null}
      {/* In the body, not here: the top bar's backdrop filter would make "fixed" relative to the bar */}
      {sheet && createPortal(<ModelSheet p={p} shown={shownModels} onClose={() => setSheet(false)} />, document.body)}
      {p.fresh.items?.length ? (
        <button className={`pill fresh multi${p.fresh.items.length > 2 ? " many" : ""}`} onClick={p.onAbout} title={t(lang, "about.info")} aria-label={p.fresh.items.map((i) => i.title).join("; ")}>
          {p.fresh.items.map((i) => (
            <span key={i.model} className={`fresh-row ${i.kind}${i.model === p.model ? " active" : ""}`} title={i.title}>
              <i aria-hidden="true" />
              {i.text}
            </span>
          ))}
        </button>
      ) : (
        <button className={`pill fresh ${p.fresh.kind}`} onClick={p.onAbout} title={t(lang, "about.info")}>
          <i aria-hidden="true" />
          <span>{p.fresh.text}</span>
        </button>
      )}
      <a className="icon-btn text" href={`#about-forecast`} aria-label={t(lang, "faq.link.long")} title={t(lang, "faq.link.long")}>
        {t(lang, "faq.link")}
      </a>
      <a className="icon-btn text" href={p.langHref} onClick={() => trackLanguageChange(lang, lang === "ar" ? "en" : "ar")} lang={lang === "ar" ? "en" : "ar"} hrefLang={lang === "ar" ? "en" : "ar"}>
        {t(lang, "language")}
      </a>
      <button className="icon-btn" onClick={p.onTheme} aria-label={t(lang, "theme")} title={t(lang, "theme")}>
        {p.theme === "dark" ? "☀" : "☾"}
      </button>
    </header>
  );
}
