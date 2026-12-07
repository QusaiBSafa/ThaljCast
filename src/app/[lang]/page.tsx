import { notFound } from "next/navigation";
import Forecast from "@/components/Forecast";
import JsonLd from "@/components/JsonLd";
import SeoContent from "@/components/SeoContent";
import { getManifest } from "@/lib/data";
import { isLang } from "@/i18n/dict";
import type { Manifest } from "@/lib/manifest";
import { homeJsonLd } from "@/lib/structuredData";

export default async function Page({ params }: PageProps<"/[lang]">) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  let manifest: Manifest | null = null;
  try {
    manifest = await getManifest();
  } catch {
    // The client retries through /api/manifest and shows an error card if that fails too
  }
  return (
    <>
      <Forecast lang={lang} initialManifest={manifest} />
      {/* Crawlable text for search engines and screen readers; opens at #about-forecast */}
      <SeoContent lang={lang} />
      <JsonLd data={homeJsonLd(lang, manifest && !manifest.demo ? manifest.generatedAt : undefined)} />
    </>
  );
}
