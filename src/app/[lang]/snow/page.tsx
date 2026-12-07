import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import SeoContent from "@/components/SeoContent";
import { isLang, type Lang } from "@/i18n/dict";
import { CITIES } from "@/lib/cities";
import { pageMetadata, SEO_COPY } from "@/lib/site";
import styles from "./snow.module.css";

type Params = { params: Promise<{ lang: string }> };

const COPY: Record<Lang, { title: string; h1: string; description: string; lead: string; openMap: string }> = {
  ar: {
    title: "توقعات الثلج في فلسطين حسب المدينة",
    h1: "توقعات الثلج في فلسطين وبلاد الشام حسب المدينة",
    description:
      "توقعات الثلج والمطر يومًا بيوم لمدن فلسطين المرتفعة مثل الخليل والقدس ورام الله، من نموذجي ECMWF وGFS، مع خط الثلج المتوقع وارتفاع كل مدينة.",
    lead: "اختر مدينتك لترى توقعات الثلج والمطر يومًا بيوم حتى 15 يومًا، أو افتح الخريطة لترى المنطقة كلها.",
    openMap: "افتح خريطة الثلج",
  },
  en: {
    title: "Snow Forecast for Palestine by Town",
    h1: "Snow forecast for Palestine and the Levant by town",
    description:
      "Day-by-day snow and rain forecasts for the high towns of Palestine such as Hebron, Jerusalem and Ramallah, from the ECMWF and GFS models, with the expected snow line and each town's elevation.",
    lead: "Pick your town for a day-by-day snow and rain outlook up to 15 days ahead, or open the map to see the whole region.",
    openMap: "Open the snow map",
  },
};

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { lang } = await params;
  if (!isLang(lang)) return {};
  return pageMetadata(lang, "/snow", COPY[lang].title, COPY[lang].description);
}

export default async function SnowIndex({ params }: Params) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const k = COPY[lang];
  return (
    <main className={styles.page}>
      <nav className={styles.crumbs} aria-label="breadcrumb">
        <Link href={`/${lang}`}>{SEO_COPY[lang].siteName}</Link> › {k.title}
      </nav>
      <h1>{k.h1}</h1>
      <p>{k.lead}</p>
      <a className={styles.cta} href={`/${lang}`}>
        {k.openMap}
      </a>
      <ul className={styles.list}>
        {CITIES.map((c) => (
          <li key={c.slug}>
            <Link href={`/${lang}/snow/${c.slug}`}>{c.name[lang]}</Link>
            <span className={styles.muted}>
              {" "}
              · {c.region[lang]} · {c.elevationM} {lang === "ar" ? "م" : "m"}
            </span>
          </li>
        ))}
      </ul>
      <SeoContent lang={lang} variant="inline" />
    </main>
  );
}
