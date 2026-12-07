# ThaljCast SEO plan

Research date: 7 December 2026. Sources are listed at the end and linked inline. Points I could not check against a source are marked **[judgement]**.

## 0. Summary and honest expectations

- **The site's biggest problem was technical, and it is now partly fixed.** `/ar` and `/en` used to send search engines an almost empty page. `Forecast` renders a "loading" placeholder on the server and the map only appears in the browser. The page had a one-line title and no other crawlable text. Google can render JavaScript, but it does so in a separate, later queue ([Google, JS SEO basics](https://developers.google.com/search/docs/crawling-indexing/javascript/javascript-seo-basics)). A canvas map has no words for it to index either way.
- **Ranking first for the head terms is not realistic this season.** The head terms are `توقعات الثلج`, `ثلج فلسطين`, `منخفض جوي` and `snow forecast Jordan`. They are dominated by news sites and ArabiaWeather (طقس العرب), which has written about snow in Palestine since at least 2012 ([example 2015](https://www.arabiaweather.com/ar/content/الثلوج-تتجدد-في-فلسطين-اعتباراً-من-ليلة-الخميس-الجمعة)), and English results by Jordan Times, The National and Ammon News ([Jordan Times](https://jordantimes.com/news/local/heavy-snowfall-expected-friday-polar-front-impact-taper-saturday)). A new `*.vercel.app` site with no links typically needs **months** to rank for competitive terms. **[judgement]**
- **Realistic targets for winter 2026/27:**
  1. Get indexed in both languages within 1–2 weeks of submitting the sitemap.
  2. Rank for long-tail and town queries (`توقعات الثلج في الخليل`, `Hebron snow forecast`, `خريطة الثلج فلسطين`, `ECMWF snow map Palestine`) within 1–3 months.
  3. Get most traffic from **sharing** (WhatsApp, Facebook groups, Telegram) during storms, not from Google.
  4. Build the links and brand searches (`ثلج كاست`) that help it rank next season.
- **Timing helps.** The Israel Meteorological Service's seasonal reports expect a strong El Niño and an "event-heavy" 2026/27 rainy season, with possible snow in the mountains after three to four years without a significant event ([ynet, reporting IMS](https://www.ynetnews.com/environment/article/sknsvm4mze)). These are scenarios, not certainties. If a snow storm comes, search demand will spike for a few days. Pages that are already indexed by then are the ones that can catch it.

## 1. Keywords and search intent

| Cluster | Example queries | Intent | Best page |
|---|---|---|---|
| Arabic, regional, head | توقعات الثلج، ثلج فلسطين، طقس فلسطين ثلج، منخفض جوي ثلج، خريطة الثلج | "Will it snow, where, when?" Mostly news intent during storms | `/ar` (map + FAQ) |
| Arabic, town | ثلج الخليل، الثلج في القدس، ثلج رام الله، ثلج نابلس، ثلج عمان | "Will it snow **here**, how much?" | `/ar/snow/{town}` |
| Arabic, country | الثلج في الأردن، الثلج في لبنان، الثلج في سوريا، ثلج جبل الشيخ | Regional, often news | `/ar` now; country hubs later |
| Arabic, event | منخفض قطبي، عاصفة ثلجية + storm name, "هل ستثلج" + day | Spikes 2–5 days before a storm | Event page (section 6) |
| English | snow forecast Palestine, snow forecast Jordan, Levant snow map, Hebron snow, Amman snow forecast, Mount Hermon snow forecast | Expats, journalists, hikers, skiers | `/en`, `/en/snow/{town}` |
| Model nerds | ECMWF snow map Middle East, GFS snowfall Levant | Comparing models | `/en`, `/ar` |

Notes:
- People search in **Gulf/Levantine colloquial forms** too, for example `هل رح تثلج`, `ثلجة`, `متى الثلج`. Use them naturally in FAQ questions and event pages, not as keyword lists. **[judgement]**
- In Palestinian usage `فلسطين` is the main regional word, so it leads in titles. `بلاد الشام` and `Levant` come second. In English, add country names (Jordan, Lebanon, Syria) because English searchers rarely type "Levant". **[judgement]**
- Check real volumes in Google Search Console after 2–4 weeks. Use Google Trends (region: Palestine, Jordan) to compare `ثلج` and `الثلج`, and `توقعات الطقس` and `طقس`. I could not reach Trends from the research sandbox.

## 2. Competitors and what they do

| Competitor | What ranks | Their strength | Our opening |
|---|---|---|---|
| ArabiaWeather (طقس العرب) | News-style articles per storm, per country (Palestine, Jordan), dated, with a named forecaster | Authority, years of links, daily publishing, Arabic first | They write articles, not an interactive **model-comparison map** with totals in cm and a snow line. Our pages are data-driven and update every run |
| Palestinian Meteorological Department (PMD), Jordan Meteorological Department (JMD) | Official daily bulletins, repeated by WAFA, Ammon, Jordan Times ([WAFA example](https://english.wafa.ps/Pages/Details/167647)) | Official status and warnings | We should **link to them** for warnings (done in the FAQ). This builds trust and avoids competing on "official" |
| Facebook pages and groups (for example "طقس فلسطين" PalWeather, Syrian coast weather pages) | Not Google; they win the **share** channel. ArabiaWeather has reused their photos ([example](https://www.arabiaweather.com/fr/content/مربعانية-الشتاء-تبدأ-بالعواصف-و-الأمطار-الشديدة-على-فلسطين-،-أكثر-من-120-ملم-في-شمال-البلاد)) | Huge reach during storms | Partner with them: our map links and OG cards make their posts better (section 8) |
| snow-forecast.com | Ski-resort pages (Mzaar, Lebanon) with "next snow" text and 6-day tables ([Mzaar](https://www.snow-forecast.com/resorts/Faraya/6day/mid)) | Text summary generated from data on every page | **Copy this pattern** for towns. Done in `/[lang]/snow/[city]` |
| Windy, yr.no, Meteoblue | Global brands for generic weather queries | Global authority | We cannot beat them on generic terms. We win on Arabic, local towns and the snow focus |
| Israeli outlets (Times of Israel, ynet, IMS) | English "snow Jerusalem" queries | Authority in English | Target `Hebron`, `Ramallah` and the Arabic forms of Jerusalem, where they are weaker |

## 3. Why a JS map app is hard to rank, and the fix

1. **No text in the server HTML.** **Fixed:** `src/components/SeoContent.tsx` renders a real heading, introduction, town links and a 7-question FAQ on the server for `/ar` and `/en`. On the map page it is closed by default and opens when the URL hash is `#about-forecast`, with no JS needed. **It must be reachable from a visible link** (see "Lead to-do"). Content that crawlers see but users cannot is hidden-text spam ([Google spam policies](https://developers.google.com/search/docs/essentials/spam-policies)).
2. **One URL for the whole region.** A single page cannot rank for 20 towns. **Started:** `/[lang]/snow` (hub) and `/[lang]/snow/{hebron,jerusalem,ramallah}`. Each town page has a specific introduction (elevation, how snow reaches it) and a button that opens the map centred on the town (`?c=lon,lat&z=`). When real data is published (`MANIFEST_URL` set, `demo` false), it also shows a **summary sentence and a day-by-day table built from the same grids as the map**: snow in cm, rain in mm and the lowest snow line per local day, for ECMWF and GFS, with a "less certain" mark after day 7. With demo data it shows **no numbers**, only a clear notice, so invented storms are never shown as a forecast.
3. **Doorway and scaled-content risk.** Google treats "substantially similar pages" built to rank for similar queries, and "many pages generated for the primary purpose of manipulating Search rankings", as spam ([spam policies](https://developers.google.com/search/docs/essentials/spam-policies); [March 2024 update](https://developers.google.com/search/blog/2024/03/core-update-spam-policies)). So: **add towns slowly**, and only with an introduction specific to each town. Good next candidates are Nablus, Bethlehem, Halhul, Amman, Salt, Ajloun, Shoubak, Tafilah, Safad, Mount Hermon (جبل الشيخ), Faraya/Mzaar, the Cedars, Sweida and Bloudan. Do not add hundreds of templated villages.
4. **Query-string variants.** The map writes `?c=&z=&t=&l=&m=` into the URL. Every page has a canonical without the query (`/ar`), so shared links do not create duplicates.

## 4. Technical SEO (implemented)

| Item | Where | Notes |
|---|---|---|
| Titles and descriptions per language, Arabic first | `src/lib/site.ts` (`SEO_COPY`), layout | Arabic: "توقعات الثلج والمطر في فلسطين وبلاد الشام - خريطة 15 يومًا \| ثلج كاست". Town pages: "توقعات الثلج في الخليل - 15 يومًا \| ثلج كاست" |
| `metadataBase` | layout | `SITE_URL` env, else `https://thaljcast.vercel.app` |
| Canonical, hreflang `ar`/`en`/`x-default` | `pageMetadata()` | x-default → `/en`. `/` is an Accept-Language **redirect** (proxy), so it cannot be an hreflang target. Google's x-default guidance: [blog](https://developers.google.com/search/blog/2023/05/x-default), [docs](https://developers.google.com/search/docs/specialty/international/localized-versions) |
| `sitemap.xml` with hreflang alternates | `src/app/sitemap.ts` | Prerendered, regenerated hourly. `lastmod` is the manifest `generatedAt` (real data only). Google ignores lastmod values that are not consistently accurate, so none is given for demo data |
| `robots.txt` | `src/app/robots.ts` | Allows everything except `/api/`. Never block `/demo/`, Blob or the MapLibre worker: rendering needs them |
| OG and Twitter images | `src/app/[lang]/opengraph-image.tsx`, `twitter-image.tsx`, `og.tsx` | 1200×630, prerendered with `next/og`. Latin text only, because the bundled font has no Arabic glyphs. The Arabic title and description still show under the image in WhatsApp and Facebook. To get an Arabic card, load an Arabic TTF (for example Noto Sans Arabic, OFL) into `ImageResponse({ fonts })` and test the shaping. Satori says Arabic shaping uses HarfBuzz with a simplified bidi ([satori README](https://github.com/vercel/satori)) |
| JSON-LD | `src/lib/structuredData.ts`, `src/components/JsonLd.tsx` | Map page: `WebSite`, `WebApplication`, `FAQPage`. Town pages: `WebPage` about a `Place` with `GeoCoordinates`, plus `BreadcrumbList`. **FAQ rich results no longer appear in Google** (stopped 7 May 2026; [SEJ](https://www.searchenginejournal.com/google-drops-faq-rich-results/574429/), [Google FAQ docs](https://developers.google.com/search/docs/appearance/structured-data/faqpage)). The markup is harmless and still helps machines and AI answers understand the page, but expect no rich snippet. `Dataset` markup was **not** added: it is for downloadable datasets in Dataset Search ([docs](https://developers.google.com/search/docs/appearance/structured-data/dataset)), and our TCF grids are not a public dataset product. Revisit if you publish CSV or JSON downloads. Structured data must match visible content ([guidelines](https://developers.google.com/search/docs/appearance/structured-data/sd-policies)), and ours does |
| Search Console and Bing verification | layout `verification` | Set `GOOGLE_SITE_VERIFICATION` and `BING_SITE_VERIFICATION` (the token only) in Vercel env, then redeploy |
| Freshness | Town pages show the run time; `dateModified` in JSON-LD; sitemap lastmod | Real freshness comes from the data itself. Do not fake dates |

### URL slugs: Latin or Arabic?
Google supports UTF-8 Arabic paths and recommends using the audience's language in URLs, percent-encoded in links ([URL structure](https://developers.google.com/search/docs/crawling-indexing/url-structure)). I kept **Latin slugs shared across languages** (`/ar/snow/hebron`, `/en/snow/hebron`) because:
- They stay readable when pasted into WhatsApp. Arabic URLs often turn into long `%D8%…` strings.
- Each hreflang pair is the same path with a different prefix.

The ranking gain from an Arabic slug is small. Title, H1 and body text carry the language signal. **[judgement]** If you want Arabic slugs later, add them as the canonical for `/ar` only and 301 the Latin ones.

### Core Web Vitals on a heavy map page
- MapLibre is already loaded with `next/dynamic(..., { ssr: false })` in `Forecast`, so it is not in the server HTML. GA4 loads `afterInteractive`.
- Still to do (owned by the map agent):
  - Reserve the map box so nothing shifts (CLS).
  - Make the first paint a static, useful frame (title, freshness pill, timeline skeleton) for LCP.
  - Load forecast chunk 2 (days 8–15) only when the user scrubs past day 7.
  - Keep main-thread work for overlay rendering in the worker (INP).
- The town pages are plain HTML and get good vitals for free. This is another reason to send search traffic to them first.
- Measure with Search Console → Core Web Vitals (field data needs traffic) and Vercel Speed Insights.

## 5. Arabic-specific points
- `<html lang="ar" dir="rtl">` is already set per language. Keep Arabic copy in Modern Standard Arabic for titles and descriptions, and use colloquial forms in FAQ questions. **[judgement]**
- The app uses Latin digits in Arabic (design decision). That is fine for search: Google matches both digit forms. **[judgement]**
- Meta descriptions: Arabic snippets get truncated at about the same pixel width as English, so put the key phrase (`توقعات الثلج`, the town name) in the first 60 characters.
- Mention neighbouring place names people actually type (حلحول، بيت لحم، نابلس، عمان، جبل الشيخ) in real sentences, not lists.

## 6. Storm-event landing pages (seasonal)
- When the models first agree on a snow event 3–6 days out, publish **one** page per event, for example `/ar/snow/event/2027-01-storm` titled "منخفض قطبي وثلوج متوقعة على فلسطين والأردن من الخميس". It should contain:
  - Short human-written text: what, where and above what height.
  - A table generated from the town outlooks.
  - A map deep link with `?t=` at the peak.
  - Links to official PMD and JMD warnings.
- After the event, update it to "what happened" (photos, totals) and keep the URL. Next year it can rank for "ثلج 2027".
- Build the template now (a `src/app/[lang]/snow/event/[slug]` route reading a small JSON or MDX file), so on the day it only takes copy. Not implemented: it needs editorial content.
- Do not create event pages for storms that are only in one model at day 10+. That is the rumour pattern ArabiaWeather publicly debunks ([example](https://www.arabiaweather.com/content/لا-صحة-لوجود-عواصف-ثلجية-على-فلسطين-فترة-أعياد-الميلاد)), and it costs trust.

## 7. Search Console and Bing
1. Google Search Console → **Add property → URL prefix** → `https://thaljcast.vercel.app/`. A Domain property needs DNS, which you do not control on `vercel.app`. Choose **HTML tag**, copy only the `content` value, and set it as `GOOGLE_SITE_VERIFICATION` in Vercel (Production). Redeploy, then click Verify ([Google help](https://support.google.com/webmasters/answer/9008080)). Once GA4 is live, the "Google Analytics" method also works.
2. Sitemaps → submit `sitemap.xml`. URL Inspection → "Request indexing" for `/ar`, `/en` and each town page.
3. Bing Webmaster Tools → **Import from Google Search Console** to skip a second verification ([Bing blog](https://blogs.bing.com/webmaster/september-2019/Import-sites-from-Search-Console-to-Bing-Webmaster-Tools)). Or set `BING_SITE_VERIFICATION` (meta `msvalidate.01`). IndexNow can be added later to push updated town pages each run.
4. **Custom domain:** a short domain (for example `thaljcast.com` or a `.ps` name) is easier to share and to verify as a Domain property. Set `SITE_URL` to it and add a 301 from `*.vercel.app` (Vercel does this when the domain is primary). Do it **before** links accumulate. **[judgement]**

## 8. Links and distribution (where the traffic will come from)
- **WhatsApp, Telegram, Facebook.** Make sharing one tap. The lead should add a "Share" button: Web Share API with the current deep link (OG card included). Post the map link in Palestinian and Jordanian weather groups **when a storm is forecast**, with one useful sentence ("ECMWF and GFS both show 10–20 cm above 900 m on Thursday; see your town"), not spam.
- **Weather page admins** (PalWeather-style pages, Jordanian and Syrian weather pages) need visuals. Offer them free use of screenshots with credit and a link, or an embeddable map later.
- **Local news** (WAFA, Ma'an, Al-Quds, Ammon, Roya, Jordan Times). Pitch them the "compare two models" angle before a storm. One link from a news site is worth more than months of on-page tweaks. **[judgement]**
- **Universities:**
  - Birzeit, An-Najah, Hebron University and Palestine Polytechnic geography and engineering departments, and student clubs. Offer the tool for teaching NWP basics.
  - Ask for a link from a resources page.
  - Open-source the repository, if you plan to, with a link from the README.
- **Directories:** Wikipedia external links are not for promotion, so skip. Product Hunt, Hacker News "Show HN" and r/Palestine or r/jordan (follow each subreddit's rules) give a few early links in English.
- Avoid buying links or link exchanges. They count as link spam ([spam policies](https://developers.google.com/search/docs/essentials/spam-policies)).

## 9. Prioritized action plan

### Week 1 (code done here, plus manual steps)
1. Merge this work. Wire a visible link to `#about-forecast` and to `/[lang]/snow` in the UI (Lead to-do).
2. Set `GOOGLE_SITE_VERIFICATION` and redeploy. Verify in Search Console, submit the sitemap and request indexing for the 8 URLs.
3. Import into Bing Webmaster Tools.
4. Make sure real data is live (`MANIFEST_URL`). Until it is, town pages show no numbers and the map shows demo storms. Do not promote the site while it is in demo mode.
5. Test previews: paste `/ar` into WhatsApp and Facebook (Sharing Debugger), and run the Rich Results Test and URL Inspection → "View tested page" to confirm the FAQ text is in the rendered HTML.

### Month 1
1. Add 6–10 more towns with real, specific introductions (list in section 3). Add country hubs (`/ar/snow/jordan`, `/ar/snow/lebanon`, `/ar/snow/syria`) once there are at least 3 towns each.
2. Add a Share button, and analytics events (docs/analytics.md).
3. Set up a custom domain and `SITE_URL`.
4. Reach out to 5 weather pages, 3 news sites and 2 universities.
5. Build the event-page template.
6. Read Search Console queries weekly. Rewrite titles and descriptions for pages with impressions but a low CTR.

### Seasonal (December–February peak; storms anytime November–March)
1. Pre-storm (day −5 to −2): publish the event page, share it in groups and pitch news sites.
2. During the storm: keep the town pages fresh (automatic). Post updates in groups after each model run that changes the picture.
3. Post-storm: update the event page with what happened and photos (with permission). Ask the groups that shared it to link back.
4. Off-season: keep the pages live (do not noindex) and write 2–3 evergreen explainers in Arabic ("كيف تقرأ خريطة الثلج"، "ما هو خط الثلج"، "الفرق بين ECMWF وGFS"), then bring back the season promotion in November.

## Lead to-do (files this agent did not touch)
- Add a visible link `href="#about-forecast"` (label: "حول التوقعات والأسئلة الشائعة" / "About this forecast & FAQ") in `About.tsx` and/or the top bar menu. **Required**, otherwise the map-page text is hidden.
- Add a link to `/${lang}/snow` ("توقعات المدن" / "Town forecasts") near the search box or in About.
- Optional: in `PointPopup.tsx`, when the tapped point is near a town that has a page, link to it.

## Sources
- Google: [JavaScript SEO basics](https://developers.google.com/search/docs/crawling-indexing/javascript/javascript-seo-basics) · [Localized versions / hreflang](https://developers.google.com/search/docs/specialty/international/localized-versions) · [x-default](https://developers.google.com/search/blog/2023/05/x-default) · [Spam policies](https://developers.google.com/search/docs/essentials/spam-policies) · [March 2024 spam policies](https://developers.google.com/search/blog/2024/03/core-update-spam-policies) · [FAQPage docs](https://developers.google.com/search/docs/appearance/structured-data/faqpage) · [2023 FAQ/HowTo change](https://developers.google.com/search/blog/2023/08/howto-faq-changes) · [Dataset](https://developers.google.com/search/docs/appearance/structured-data/dataset) · [Structured data guidelines](https://developers.google.com/search/docs/appearance/structured-data/sd-policies) · [URL structure](https://developers.google.com/search/docs/crawling-indexing/url-structure) · [Verify ownership](https://support.google.com/webmasters/answer/9008080) · [Add a property](https://support.google.com/webmasters/answer/34592)
- [SEJ: Google drops FAQ rich results (2026)](https://www.searchenginejournal.com/google-drops-faq-rich-results/574429/)
- [Bing: import from Search Console](https://blogs.bing.com/webmaster/september-2019/Import-sites-from-Search-Console-to-Bing-Webmaster-Tools)
- Competitors and context: [ArabiaWeather Palestine snow](https://www.arabiaweather.com/ar/content/الثلوج-تتجدد-في-فلسطين-اعتباراً-من-ليلة-الخميس-الجمعة) · [ArabiaWeather rumour debunk](https://www.arabiaweather.com/content/لا-صحة-لوجود-عواصف-ثلجية-على-فلسطين-فترة-أعياد-الميلاد) · [Jordan Times snow coverage](https://jordantimes.com/news/local/heavy-snowfall-expected-friday-polar-front-impact-taper-saturday) · [Ammon News](https://en.ammonnews.net/article/87988) · [WAFA/PMD](https://english.wafa.ps/Pages/Details/167647) · [snow-forecast.com Mzaar](https://www.snow-forecast.com/resorts/Faraya/6day/mid) · [Al Jazeera on the Feb 2021 snow](https://www.aljazeera.net/news/2021/2/18/موجة-ثلجية-نادرة-بالمنطقة-معاناة-أكبر) · [ynet: IMS El Niño 2026/27 outlook](https://www.ynetnews.com/environment/article/sknsvm4mze)
- Next.js 16 docs in `node_modules/next/dist/docs/app/`: `api-reference/file-conventions/metadata/{sitemap,robots,opengraph-image}.md`, `api-reference/functions/generate-metadata.md`, `guides/json-ld.md`, `api-reference/file-conventions/loading.md` (status codes and streaming 404s get `noindex`)
