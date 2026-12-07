import type { MetadataRoute } from "next";
import { cacheLife } from "next/cache";
import { LOCALES } from "@/i18n/dict";
import { CITIES } from "@/lib/cities";
import { getManifest } from "@/lib/data";
import { absUrl } from "@/lib/site";

/** Every language version of every indexable page, each with its hreflang alternates. */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  "use cache";
  // Regenerated hourly so lastModified tracks forecast updates closely enough
  cacheLife("hours");
  // lastmod = when the forecast data last changed. Google ignores lastmod values that are not
  // consistently accurate, so none is given for demo data or the static hub page.
  let forecastTime: string | undefined;
  try {
    const m = await getManifest();
    if (!m.demo) forecastTime = m.generatedAt;
  } catch {}
  const paths: { path: string; changeFrequency: "hourly" | "weekly"; priority: number; live: boolean }[] = [
    { path: "", changeFrequency: "hourly", priority: 1, live: true },
    { path: "/snow", changeFrequency: "weekly", priority: 0.7, live: false },
    ...CITIES.map((c) => ({ path: `/snow/${c.slug}`, changeFrequency: "hourly" as const, priority: 0.8, live: true })),
  ];
  return paths.flatMap(({ path, changeFrequency, priority, live }) => {
    const languages: Record<string, string> = Object.fromEntries(LOCALES.map((l) => [l, absUrl(`/${l}${path}`)]));
    languages["x-default"] = absUrl(`/en${path}`);
    return LOCALES.map((lang) => ({
      url: absUrl(`/${lang}${path}`),
      ...(live && forecastTime ? { lastModified: forecastTime } : {}),
      changeFrequency,
      priority,
      alternates: { languages },
    }));
  });
}
