# Open questions and assumptions

## Questions only you can answer
1. **Public or private repo?** Public makes GitHub Actions free and unlimited. A private repo needs hourly polling, and may still use most of the free allowance. *Assumed: public.*
2. **Truly non-commercial?** Vercel Hobby and Open-Meteo's free tier both forbid commercial use. Would ads, donations, sponsorship or use by an organisation ever happen? If yes, we plan for Open-Meteo's paid API and Vercel Pro from the start.
3. **Borders and place names.** This region is politically sensitive. Options:
   - (a) show the basemap's default boundaries in low contrast,
   - (b) hide country borders and show only coastlines and towns,
   - (c) something else.
   Also: which names to show for contested places, in each language? The prototype shows no borders. *Assumed: (b) until you decide.*
4. **Default language and digits.** Arabic as default for everyone, or only for Arabic-language browsers? Western digits (0–9) or Arabic-Indic (٠–٩) by default? *Assumed: follow the browser, Western digits.*
5. **Arabic reviewer.** Is there a native Levantine Arabic speaker who can review all UI text and the "less certain" wording?
6. **Coverage box.** Lat 27.5–37.0 N, lon 32.5–40.0 E covers Sinai to Aleppo and western Jordan and Syria. Should it reach further east (Deir ez-Zor, eastern Jordan) at the cost of Open-Meteo calls? Should Cyprus or southern Turkey be included?
7. **Which models are "must have" in v1?** The plan uses ECMWF IFS and GFS. AIFS (ECMWF's AI model) is free and often skilful, and could replace or join GFS later. Interested?
8. **Domain name and branding.** Is "ThaljCast" final? Do you have a domain? Logo preferences?
9. **Success test cases.** Which 3–5 past snow events (dates and places) matter most to you for calibrating the snow line? Hebron January 2013 is assumed to be one.

## Assumptions made in this design (correct me if wrong)
- The app is anonymous: no accounts, no saved data on a server, and drawn areas stay on the device.
- 3-hourly time steps are acceptable even where GFS has hourly data, because both models are then shown the same way.
- The terrain-adjusted snow estimate (snow line = freezing level − 300 m, snow ratio 0.7 cm per mm) is the right default, with the raw model view one tap away.
- Times are shown in the device's own time zone.
- Point popups may call Open-Meteo directly from the user's browser (this shares the free API with users' IPs). If you prefer that browsers talk only to our own domain, we would need a cached proxy, which costs Vercel function time.

## Things I could not verify (to check in milestone M1)
- Open-Meteo's exact call-weight for 15-day requests, and whether `freezing_level_height` exists for `ecmwf_ifs025` (my sandbox could not reach the API).
- The metadata URL Open-Meteo uses for "last model run".
- Whether `deg0l` (freezing level) is in ECMWF's free open-data subset.
- Exact current GitHub Actions allowance for private repos.
- Exact attribution wording for the DEM and GeoNames.
