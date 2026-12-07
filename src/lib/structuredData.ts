import type { Lang } from "@/i18n/dict";
import { SEO_TEXT } from "@/components/seoText";
import type { City } from "./cities";
import { absUrl, SEO_COPY } from "./site";

/** WebSite + WebApplication + FAQPage for the map page. Everything here is also visible on the page. */
export function homeJsonLd(lang: Lang, dateModified?: string) {
  const url = absUrl(`/${lang}`);
  const seo = SEO_COPY[lang];
  return [
    {
      "@context": "https://schema.org",
      "@type": "WebSite",
      "@id": `${absUrl("/")}#website`,
      name: SEO_COPY.en.siteName,
      alternateName: [SEO_COPY.ar.siteName, "Thalj Cast"],
      url: absUrl(`/${lang}`),
      inLanguage: ["ar", "en"],
    },
    {
      "@context": "https://schema.org",
      "@type": "WebApplication",
      name: seo.siteName,
      url,
      description: seo.description,
      inLanguage: lang,
      applicationCategory: "WeatherApplication",
      operatingSystem: "Any (web browser)",
      isAccessibleForFree: true,
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      areaServed: ["Palestine", "Jordan", "Lebanon", "Syria"].map((name) => ({ "@type": "Place", name })),
      ...(dateModified ? { dateModified } : {}),
    },
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      inLanguage: lang,
      mainEntity: SEO_TEXT[lang].faq.map((f) => ({
        "@type": "Question",
        name: f.q,
        acceptedAnswer: { "@type": "Answer", text: f.a },
      })),
    },
  ];
}

/** WebPage about a place, plus breadcrumbs, for a town landing page. */
export function cityJsonLd(lang: Lang, city: City, title: string, description: string, dateModified?: string) {
  const url = absUrl(`/${lang}/snow/${city.slug}`);
  return [
    {
      "@context": "https://schema.org",
      "@type": "WebPage",
      name: title,
      description,
      url,
      inLanguage: lang,
      ...(dateModified ? { dateModified } : {}),
      about: {
        "@type": "Place",
        name: city.name[lang],
        geo: { "@type": "GeoCoordinates", latitude: city.lat, longitude: city.lon, elevation: city.elevationM },
      },
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: SEO_COPY[lang].siteName, item: absUrl(`/${lang}`) },
        { "@type": "ListItem", position: 2, name: lang === "ar" ? "توقعات الثلج" : "Snow forecast", item: absUrl(`/${lang}/snow`) },
        { "@type": "ListItem", position: 3, name: city.name[lang], item: url },
      ],
    },
  ];
}
