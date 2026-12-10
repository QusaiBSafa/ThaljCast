import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import JsonLd from "@/components/JsonLd";
import SeoContent from "@/components/SeoContent";
import { isLang, localeTag, t, type Lang } from "@/i18n/dict";
import { CITIES, getCity, mapLink, type City } from "@/lib/cities";
import { getCityOutlook, type ModelOutlook } from "@/lib/cityOutlook";
import { MODELS } from "@/lib/models";
import { pageMetadata, SEO_COPY } from "@/lib/site";
import { cityJsonLd } from "@/lib/structuredData";
import styles from "../snow.module.css";

type Params = { params: Promise<{ lang: string; city: string }> };

export function generateStaticParams() {
  return CITIES.map((c) => ({ city: c.slug }));
}

function copy(lang: Lang, c: City) {
  const n = c.name[lang];
  return lang === "ar"
    ? {
        title: `توقعات الثلج في ${n} - 15 يومًا`,
        h1: `توقعات الثلج والمطر في ${n}`,
        description: `هل سيتساقط الثلج في ${n}؟ توقعات الثلج والمطر في ${n} يومًا بيوم حتى 15 يومًا من نموذجي ECMWF وGFS، مع خط الثلج المتوقع مقارنة بارتفاع المدينة (نحو ${c.elevationM} م).`,
        openMap: `افتح خريطة الثلج على ${n}`,
        outlook: "التوقعات يومًا بيوم",
        day: "اليوم",
        snow: "ثلج (سم)",
        rain: "مطر (مم)",
        line: "أدنى خط ثلج (م)",
        run: (label: string, run: string) => `${label}، تشغيل ${run}`,
        gridNote: `القيم من شبكة النموذج (نحو 25 كم) عند موقع ${n}. على المرتفعات قد يختلف الثلج الفعلي؛ افتح الخريطة وانقر على حيّك لترى توقعات الموقع وارتفاعه.`,
        demo: "الموقع يعمل حاليًا ببيانات تجريبية، لذلك لا نعرض أرقامًا هنا حتى لا تُقرأ كتوقعات حقيقية. ستظهر التوقعات اليومية هنا تلقائيًا عند نشر البيانات الحقيقية.",
        unavailable: "تعذّر تحميل ملخّص التوقعات الآن. الخريطة تعرض أحدث التوقعات.",
        summaryNone: (m: string) => `لا يتوقع ${m} ثلجًا في ${n} خلال فترة التوقعات.`,
        summarySnow: (m: string, cm: string, day: string) => `يتوقع ${m} نحو ${cm} سم من الثلج في ${n} خلال فترة التوقعات، أكثرها يوم ${day}.`,
        crumbsSnow: "توقعات الثلج",
        elevation: `الارتفاع: نحو ${c.elevationM} م`,
        other: "مدن أخرى",
      }
    : {
        title: `${n} Snow Forecast - 15 days`,
        h1: `${n} snow and rain forecast`,
        description: `Will it snow in ${n}? Day-by-day snow and rain forecast for ${n} up to 15 days ahead from the ECMWF and GFS models, with the expected snow line compared with the town's elevation (about ${c.elevationM} m).`,
        openMap: `Open the snow map at ${n}`,
        outlook: "Day-by-day outlook",
        day: "Day",
        snow: "Snow (cm)",
        rain: "Rain (mm)",
        line: "Lowest snow line (m)",
        run: (label: string, run: string) => `${label}, ${run} run`,
        gridNote: `Values are model-grid values (about 25 km) at ${n}. On hills the real snow can differ; open the map and tap your neighbourhood for a point forecast at its elevation.`,
        demo: "The site is currently running on demo data, so no numbers are shown here, to avoid them being read as a real forecast. The daily outlook will appear here automatically once real data is published.",
        unavailable: "The forecast summary could not be loaded right now. The map shows the latest forecast.",
        summaryNone: (m: string) => `${m} expects no snow in ${n} during the forecast period.`,
        summarySnow: (m: string, cm: string, day: string) => `${m} expects about ${cm} cm of snow in ${n} over the forecast period, most of it on ${day}.`,
        crumbsSnow: "Snow forecast",
        elevation: `Elevation: about ${c.elevationM} m`,
        other: "Other towns",
      };
}

function fmtDate(lang: Lang, ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Intl.DateTimeFormat(localeTag(lang), { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(
    Date.UTC(y, m - 1, d, 12),
  );
}

function fmtRun(lang: Lang, iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const day = new Intl.DateTimeFormat(localeTag(lang), { day: "numeric", month: "short", timeZone: "UTC" }).format(ms);
  return `${day} ${String(new Date(ms).getUTCHours()).padStart(2, "0")}Z`;
}

const num = (lang: Lang, v: number, digits = 1) =>
  new Intl.NumberFormat(localeTag(lang), { maximumFractionDigits: digits }).format(v);

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { lang, city } = await params;
  const c = getCity(city);
  if (!isLang(lang) || !c) return {};
  const k = copy(lang, c);
  return pageMetadata(lang, `/snow/${c.slug}`, k.title, k.description);
}

function ModelTable({ lang, c, m }: { lang: Lang; c: City; m: ModelOutlook }) {
  const k = copy(lang, c);
  return (
    <>
      <h3>{k.run(m.label, fmtRun(lang, m.run))}</h3>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">{k.day}</th>
              <th scope="col">{k.snow}</th>
              <th scope="col">{k.rain}</th>
              <th scope="col">{k.line}</th>
            </tr>
          </thead>
          <tbody>
            {m.days.map((d, i) => (
              <tr key={d.date} className={d.snowCm >= 0.5 ? styles.snowDay : undefined}>
                <th scope="row">
                  {fmtDate(lang, d.date)}
                  {i >= 7 && <span className={styles.muted}> · {t(lang, "lessCertain")}</span>}
                </th>
                <td>{num(lang, d.snowCm)}</td>
                <td>{num(lang, d.rainMm)}</td>
                <td>{d.minSnowLineM === null ? "–" : num(lang, Math.round(d.minSnowLineM / 50) * 50, 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export default async function CityPage({ params }: Params) {
  const { lang, city } = await params;
  const c = getCity(city);
  if (!isLang(lang) || !c) notFound();
  const k = copy(lang, c);
  const outlook = await getCityOutlook(c.lat, c.lon, c.timeZone);

  return (
    <main className={styles.page}>
      <nav className={styles.crumbs} aria-label="breadcrumb">
        <Link href={`/${lang}`}>{SEO_COPY[lang].siteName}</Link> › <Link href={`/${lang}/snow`}>{k.crumbsSnow}</Link> ›{" "}
        {c.name[lang]}
      </nav>
      <h1>{k.h1}</h1>
      <p className={styles.muted}>
        {c.region[lang]} · {k.elevation}
      </p>
      <p>{c.intro[lang]}</p>
      <a className={styles.cta} href={mapLink(lang, c)}>
        {k.openMap}
      </a>

      <h2>{k.outlook}</h2>
      {outlook.status === "demo" && <p className={styles.notice}>{k.demo}</p>}
      {outlook.status === "unavailable" && <p className={styles.notice}>{k.unavailable}</p>}
      {outlook.status === "ok" && (
        <>
          {outlook.models.map((m) => {
            const total = m.days.reduce((s, d) => s + d.snowCm, 0);
            const peak = m.days.reduce((a, b) => (b.snowCm > a.snowCm ? b : a), m.days[0]);
            const label = MODELS[m.model].shortLabel;
            return (
              <p key={m.model}>
                {total < 0.5 ? k.summaryNone(label) : k.summarySnow(label, num(lang, total, 0), fmtDate(lang, peak.date))}
              </p>
            );
          })}
          {outlook.models.map((m) => (
            <ModelTable key={m.model} lang={lang} c={c} m={m} />
          ))}
          <p className={styles.muted}>{k.gridNote}</p>
        </>
      )}

      <h2>{k.other}</h2>
      <ul className={styles.list}>
        {CITIES.filter((o) => o.slug !== c.slug).map((o) => (
          <li key={o.slug}>
            <Link href={`/${lang}/snow/${o.slug}`}>{copy(lang, o).h1}</Link>
          </li>
        ))}
      </ul>

      <SeoContent lang={lang} variant="inline" />
      <JsonLd
        data={cityJsonLd(lang, c, k.title, k.description, outlook.status === "ok" ? outlook.generatedAt : undefined)}
      />
    </main>
  );
}
