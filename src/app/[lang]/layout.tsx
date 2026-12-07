import type { Metadata, Viewport } from "next";
import { notFound } from "next/navigation";
import Analytics from "@/components/Analytics";
import { Analytics as VercelAnalytics } from "@vercel/analytics/next";
import { isLang, LOCALES } from "@/i18n/dict";
import { pageMetadata, SEO_COPY, SITE_URL } from "@/lib/site";
import "../globals.css";

export function generateStaticParams() {
  return LOCALES.map((lang) => ({ lang }));
}

export async function generateMetadata({ params }: LayoutProps<"/[lang]">): Promise<Metadata> {
  const { lang } = await params;
  if (!isLang(lang)) return {};
  const seo = SEO_COPY[lang];
  const google = process.env.GOOGLE_SITE_VERIFICATION;
  const bing = process.env.BING_SITE_VERIFICATION;
  return {
    // A string, not a URL instance, so this stays serializable (see generate-metadata docs)
    metadataBase: SITE_URL,
    applicationName: seo.siteName,
    // Pages under this layout set their own title; the template appends the brand
    ...pageMetadata(lang, "", `${seo.title} | ${seo.siteName}`, seo.description),
    title: { default: `${seo.title} | ${seo.siteName}`, template: `%s | ${seo.siteName}` },
    keywords:
      lang === "ar"
        ? ["توقعات الثلج", "ثلج فلسطين", "منخفض جوي", "طقس فلسطين", "الثلج في الأردن", "خريطة الثلج", "خط الثلج"]
        : ["snow forecast Palestine", "snow forecast Jordan", "Levant snow map", "ECMWF", "GFS", "snow line"],
    formatDetection: { telephone: false, address: false, email: false },
    ...(google || bing
      ? { verification: { ...(google ? { google } : {}), ...(bing ? { other: { "msvalidate.01": bing } } : {}) } }
      : {}),
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#eef3f9" },
    { media: "(prefers-color-scheme: dark)", color: "#0e1522" },
  ],
};

export default async function RootLayout({ children, params }: LayoutProps<"/[lang]">) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  return (
    <html lang={lang} dir={lang === "ar" ? "rtl" : "ltr"} suppressHydrationWarning>
      <body>
        {children}
        <Analytics />
        <VercelAnalytics />
      </body>
    </html>
  );
}
