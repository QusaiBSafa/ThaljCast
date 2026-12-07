"use client";

import Script from "next/script";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { CONSENT_KEY, GA_ID } from "@/lib/analytics";

/**
 * Opt-in Google Analytics 4. Renders nothing unless NEXT_PUBLIC_GA_ID is set at build time.
 *
 * Privacy defaults:
 * - Consent Mode: analytics_storage starts as NEXT_PUBLIC_GA_CONSENT_DEFAULT ("denied" unless set to
 *   "granted"); a visitor's stored choice (setAnalyticsConsent) overrides it. Advertising storage,
 *   ad personalization and Google signals are always off.
 * - Page views are sent manually with the path only (no query string), because the map writes its
 *   view state into the URL and would otherwise create thousands of distinct "pages".
 * - The tag loads with strategy "afterInteractive", after hydration, so it does not delay the map.
 */
const CONSENT_DEFAULT = process.env.NEXT_PUBLIC_GA_CONSENT_DEFAULT === "granted" ? "granted" : "denied";

export default function Analytics() {
  const pathname = usePathname();
  const first = useRef(true);

  // Later client-side navigations. The first page view is sent by the init snippet itself, so it
  // is queued after the consent default and config even if this effect runs before the script.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!GA_ID || !pathname) return;
    const w = window as unknown as { gtag?: (...a: unknown[]) => void };
    // The inline snippet defines gtag immediately and queues calls until gtag.js arrives
    w.gtag?.("event", "page_view", {
      page_location: window.location.origin + pathname,
      page_path: pathname,
      page_title: document.title,
      language: document.documentElement.lang,
    });
  }, [pathname]);

  if (!GA_ID) return null;

  const init = `
window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
window.gtag = gtag;
var stored = null;
try { stored = localStorage.getItem(${JSON.stringify(CONSENT_KEY)}); } catch (e) {}
gtag('consent', 'default', {
  ad_storage: 'denied',
  ad_user_data: 'denied',
  ad_personalization: 'denied',
  analytics_storage: (stored === 'granted' || stored === 'denied') ? stored : ${JSON.stringify(CONSENT_DEFAULT)}
});
gtag('set', 'ads_data_redaction', true);
gtag('js', new Date());
gtag('config', ${JSON.stringify(GA_ID)}, {
  send_page_view: false,
  allow_google_signals: false,
  allow_ad_personalization_signals: false
});
gtag('event', 'page_view', {
  page_location: location.origin + location.pathname,
  page_path: location.pathname,
  page_title: document.title,
  language: document.documentElement.lang
});`;

  return (
    <>
      <Script id="ga-init" strategy="afterInteractive">
        {init}
      </Script>
      <Script
        id="ga-lib"
        strategy="afterInteractive"
        src={`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(GA_ID)}`}
      />
    </>
  );
}
