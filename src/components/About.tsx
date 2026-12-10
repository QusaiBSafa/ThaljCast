"use client";

import { useEffect } from "react";
import { t, type Lang } from "@/i18n/dict";
import type { AttributionInfo } from "@/lib/attribution";

export default function About({ lang, onClose, demo, attribution }: { lang: Lang; onClose: () => void; demo: boolean; attribution: AttributionInfo }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal panel" role="dialog" aria-modal="true" aria-label={t(lang, "about.title")} onClick={(e) => e.stopPropagation()}>
        <h2>{t(lang, "about.title")}</h2>
        {demo && <p className="note">{t(lang, "banner.demo")}</p>}
        <p>{t(lang, "about.body1")}</p>
        <p>{t(lang, "about.body2")}</p>
        <p>{t(lang, "about.body3")}</p>
        <p>
          <a href={`/${lang}/snow`}>{t(lang, "snow.pages")}</a>
        </p>
        <h3>{t(lang, "about.credits")}</h3>
        <ul>
          {attribution.mode === "direct" ? (
            <>
              {attribution.ecmwf && <li>{t(lang, "attrib.ecmwf.direct", { year: attribution.year }).replace(/ {2,}/g, " ")}</li>}
              {attribution.noaa && <li>{t(lang, "attrib.noaa.direct")}</li>}
              {attribution.dwd && <li>{t(lang, "attrib.dwd.direct")}</li>}
              {attribution.eccc && <li>{t(lang, "attrib.eccc.direct")}</li>}
              <li>{t(lang, "attrib.openmeteo.popup")}</li>
            </>
          ) : (
            <>
              <li>{t(lang, "attrib.openmeteo")}</li>
              <li>{t(lang, "attrib.ecmwf")}</li>
              <li>{t(lang, "attrib.noaa")}</li>
            </>
          )}
          <li>{t(lang, "attrib.map")}</li>
        </ul>
        <button className="btn primary" onClick={onClose} autoFocus>
          {t(lang, "about.close")}
        </button>
      </div>
    </div>
  );
}
