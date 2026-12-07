# Analytics setup (Google Analytics 4, optional)

The code is in place and is **off by default**. Nothing loads, and no cookie is set, unless `NEXT_PUBLIC_GA_ID` is set at build time.

- `src/components/Analytics.tsx` is rendered in `src/app/[lang]/layout.tsx`. It loads `gtag.js` with `next/script` `afterInteractive`, so it does not delay the map, and sends page views with the **path only**. The map writes its view into the query string, and sending it would create thousands of fake "pages".
- `src/lib/analytics.ts` holds the event helpers and `setAnalyticsConsent()`. Every function is a no-op without the ID.
- `@next/third-parties` (`GoogleAnalytics`) was not used. It is still marked experimental, and it gives no control over Consent Mode defaults or the manual page views this app needs.

## 1. Create the GA4 property
1. Go to <https://analytics.google.com> and sign in with the Google account that should own the data.
2. **Admin** (gear, bottom left) → **Create** → **Property**. Name: `ThaljCast`. Time zone: *(GMT+02:00) Palestine* or Jerusalem. Currency: any.
3. Business details: pick anything. Objectives: "Understand web and/or app traffic".
4. **Data collection → Web**. URL: `https://thaljcast.vercel.app`. Stream name: `ThaljCast web`.
5. Open the stream. In **Enhanced measurement → gear → Page views → Advanced**, turn **off** "Page changes based on browser history events". The app sends its own page views; leaving this on double-counts and logs every map pan.
6. Copy the **Measurement ID**, which looks like `G-XXXXXXXXXX`, at the top right of the stream page.
7. **Admin → Data collection and modification → Data retention**: choose 14 months. **Admin → Data collection**: leave **Google signals off**. The code also disables it.

## 2. Set the ID in Vercel and redeploy
1. <https://vercel.com/dashboard> → the **thaljcast** project → **Settings** → **Environment Variables**.
2. Add:
   - Key `NEXT_PUBLIC_GA_ID`, value `G-XXXXXXXXXX`, environment **Production** only, so previews don't pollute the data.
   - Optional: `NEXT_PUBLIC_GA_CONSENT_DEFAULT` = `denied` (default) or `granted`. See section 5.
3. `NEXT_PUBLIC_*` values are inlined at **build** time, so a change needs a new deployment. Go to **Deployments → ⋯ on the latest production deployment → Redeploy** (untick "use existing build cache"). A new commit also works. Vercel's own guide: [Environment variables](https://vercel.com/kb/guide/how-to-add-environment-variables-to-vercel).

Search Console verification tokens go in the same place: `GOOGLE_SITE_VERIFICATION` and `BING_SITE_VERIFICATION`. They are server variables (no `NEXT_PUBLIC_`) and also need a redeploy. See docs/seo.md section 7.

## 3. Verify it works
1. Open the live site and grant analytics consent for your own browser. With the default `denied`, GA receives only cookieless pings, and those don't appear in DebugView ([Google](https://support.google.com/analytics/answer/7201382)). In the DevTools console run:
   `localStorage.setItem('thaljcast.analyticsConsent','granted')`, then reload.
2. **Realtime:** GA → Reports → Realtime. Your visit should appear within a minute or so ([Google troubleshooting](https://developers.google.com/analytics/devguides/collection/ga4/troubleshoot)).
3. **DebugView:** open <https://tagassistant.google.com>, connect to the site URL, and use the site in the Tag Assistant window. Then GA → Admin → **DebugView** shows each event (`page_view`, and `layer_switch` and others once wired) with its parameters ([DebugView help](https://support.google.com/analytics/answer/7201382)).
4. DevTools → Network: requests to `googletagmanager.com/gtag/js` and `…/g/collect` should show `gcs=G1..` when consent is granted.
5. Standard reports fill in after 24–48 hours.

## 4. Link Search Console
After the Search Console property is verified (docs/seo.md section 7): GA → **Admin → Product links → Search Console links → Link**, then pick the property and the web stream. This adds "Google organic search queries" reports in GA. The data arrives about 48 hours after Search Console collects it ([Google help](https://support.google.com/analytics/answer/10737381)).

## 5. Privacy and consent
- **What the code does by default:**
  - Consent Mode with `analytics_storage` = `denied` until the visitor agrees, unless you set `NEXT_PUBLIC_GA_CONSENT_DEFAULT=granted`.
  - `ad_storage`, `ad_user_data` and `ad_personalization` are always `denied`.
  - Google signals and ad personalization are off, and ads data redaction is on.
  - No coordinates, search text or drawn shapes are sent, only coarse values (layer, model, rounded area size).
  - Consent Mode API reference: [Google](https://developers.google.com/tag-platform/security/guides/consent).
- **Why the default is `denied`:**
  - **Jordan's Personal Data Protection Law No. 24 of 2023** has applied since 17 March 2024, and processing needs the data subject's prior consent unless the law allows otherwise ([Clyde & Co](https://www.clydeco.com/en/insights/2023/10/jordan-issues-first-personal-data-protection-law), [MoDEE FAQ](https://modee.gov.jo/EN/Pages/FAQs)).
  - Visitors from the **EU/EEA, UK and Switzerland** fall under GDPR/ePrivacy, which requires consent for analytics cookies.
  - **Palestine** has no comparable data-protection law in force that I could confirm **[unverified]**. Treat its visitors the same way.
  - This is not legal advice.
- **Consequence:** with `denied` and no consent prompt, GA gets only cookieless pings. Reports will show little or nothing, because modelling needs volume. You have three options:
  1. **Add a small consent prompt.** It is a one-line bar: "نستخدم Google Analytics لفهم استخدام الموقع. موافق / لا". It calls `setAnalyticsConsent(true|false)` from `src/lib/analytics.ts`. The choice is saved in `localStorage` (`thaljcast.analyticsConsent`) and applied on every later visit before any hit is sent. The prompt is UI work, so it belongs to whoever owns the components.
  2. Set `NEXT_PUBLIC_GA_CONSENT_DEFAULT=granted` after deciding, with advice, that you don't need prior consent for your audience. Also add a privacy note on the About dialog.
  3. Use **Vercel Web Analytics** instead (below). It needs no cookie banner for basic traffic numbers.

## 6. Recommended events and key events
The helpers are already exported. **Call sites for the lead** (these files are owned by the map agent):

| Helper (`@/lib/analytics`) | Where to call | Parameters sent |
|---|---|---|
| `trackLayerSwitch(layer)` | `Forecast.tsx`, in the handler that changes `layer` (near line 270, where `q.set("l", layer)` runs), or in `TopBar.tsx`'s layer toggle `onClick` | `layer` |
| `trackModelSwitch(model)` | The model toggle handler in `TopBar.tsx` / `Forecast.tsx` | `model` |
| `trackModeSwitch(mode)` | The "This step / Total" toggle | `mode` |
| `trackAreaDrawn(kind, km2)` | `Forecast.tsx`, where a finished shape from `DrawLayer` is added to the shapes list (after `ringAreaKm2` / `summarizeArea`) | `shape`, `area_km2` rounded to 10 |
| `trackPointOpened(source)` | Where the point popup is opened: map click → `"tap"`, search result → `"search"`, my-location → `"location"` | `source` |
| `trackSearch(results)` | The search submit handler in `TopBar.tsx` | number of results only |
| `trackLanguageChange(from, to)` | The language link's `onClick` in `TopBar.tsx` (the `t(lang,"language")` button) | `from`, `to` |

In GA → Admin → **Events**, mark `area_drawn` and `point_opened` as **key events** (GA's new name for conversions). They are the best signs that a visit was useful. To report on the parameters, register custom dimensions in **Admin → Custom definitions**: `layer`, `model`, `mode`, `shape`, `source` (event scope), plus the custom metric `area_km2`.

## 7. Alternative: Vercel Web Analytics (cookieless)
- Available on all Vercel plans. It stores anonymized data and **does not use cookies** ([Vercel docs](https://vercel.com/docs/analytics), [privacy](https://vercel.com/docs/analytics/privacy-policy)), so a consent banner is usually not needed for it. **[judgement; not legal advice]**
- **Setup:**
  1. Vercel project → **Analytics** tab → **Enable**.
  2. Run `npm i @vercel/analytics`.
  3. In `src/app/[lang]/layout.tsx`, add `import { Analytics as VercelAnalytics } from "@vercel/analytics/next"` and render `<VercelAnalytics />` in `<body>`.
  4. Redeploy ([quickstart](https://vercel.com/docs/analytics/quickstart)).
- Custom events use `track()` from `@vercel/analytics`. Check the custom-event limits on your plan.
- **Trade-off:** it has page views, referrers, countries and devices, but no Search Console link, no funnels and less event detail. A reasonable setup is Vercel Web Analytics always on, with GA4 only after consent.
- For Core Web Vitals, also consider **Vercel Speed Insights** (`@vercel/speed-insights`).

## Vercel Web Analytics (cookieless, built in)

`@vercel/analytics` is installed and `<VercelAnalytics />` is rendered in `src/app/[lang]/layout.tsx`.
It sets no cookies, so it needs no consent banner. Enable it once per project:
Vercel dashboard -> project `thaljcast` -> Analytics tab -> Enable. Data appears after the next
deployment receives visits. Custom events (`track()`) need a Pro plan; page views, countries,
devices, referrers and top pages work on Hobby.
