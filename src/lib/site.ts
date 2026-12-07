import { LOCALES, type Lang } from "@/i18n/dict";

/**
 * Public origin of the site, without a trailing slash. Used for canonical URLs, hreflang, the
 * sitemap, robots.txt, Open Graph and JSON-LD. Set SITE_URL in Vercel once a custom domain exists.
 */
export const SITE_URL = (process.env.SITE_URL || "https://thaljcast.vercel.app").replace(/\/+$/, "");

/** Absolute URL for a site path such as "/ar/snow/hebron". */
export function absUrl(path: string): string {
  return `${SITE_URL}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * `alternates` for the Metadata API: a self-referencing canonical plus hreflang links for every
 * language and an x-default. English is x-default because it is the better fallback for visitors
 * whose language is neither Arabic nor English ("/" itself is a redirect, so it can't be the target).
 */
export function alternatesFor(lang: Lang, pathAfterLang = "") {
  const languages: Record<string, string> = {};
  for (const l of LOCALES) languages[l] = `/${l}${pathAfterLang}`;
  languages["x-default"] = `/en${pathAfterLang}`;
  return { canonical: `/${lang}${pathAfterLang}`, languages };
}

export const OG_LOCALE: Record<Lang, string> = { ar: "ar_PS", en: "en_US" };

/** Search-facing copy. Kept apart from the UI dictionary because it is written for search results. */
export const SEO_COPY: Record<Lang, { title: string; description: string; siteName: string }> = {
  ar: {
    title: "توقعات الثلج والمطر في فلسطين وبلاد الشام - خريطة 15 يومًا",
    description:
      "خريطة توقعات الثلج والأمطار في فلسطين والأردن ولبنان وسوريا حتى 15 يومًا، من نموذجي ECMWF الأوروبي وGFS الأمريكي. كمية الثلج المتوقعة بالسنتيمتر وخط الثلج وتوقعات لأي بلدة مثل الخليل والقدس ورام الله.",
    siteName: "ثلج كاست",
  },
  en: {
    title: "Snow Forecast Map for Palestine and the Levant - ECMWF and GFS, 15 days",
    description:
      "Snow and rain forecast map for Palestine, Jordan, Lebanon and Syria up to 15 days ahead, from the ECMWF and GFS weather models. Snow totals in cm, the snow line, and point forecasts for towns like Hebron, Jerusalem, Ramallah and Amman.",
    siteName: "ThaljCast",
  },
};

/**
 * Complete per-page metadata (title, description, canonical, hreflang, Open Graph, Twitter).
 * Child segments replace these objects wholesale, so every page builds its own from here.
 * Images come from the file-based opengraph-image / twitter-image in src/app/[lang].
 */
export function pageMetadata(lang: Lang, pathAfterLang: string, title: string, description: string) {
  const other = LOCALES.filter((l) => l !== lang);
  return {
    title,
    description,
    alternates: alternatesFor(lang, pathAfterLang),
    openGraph: {
      type: "website" as const,
      siteName: SEO_COPY[lang].siteName,
      title,
      description,
      url: `/${lang}${pathAfterLang}`,
      locale: OG_LOCALE[lang],
      alternateLocale: other.map((l) => OG_LOCALE[l]),
    },
    twitter: { card: "summary_large_image" as const, title, description },
  };
}
