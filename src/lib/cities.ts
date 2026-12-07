import type { Lang } from "@/i18n/dict";

/**
 * Towns that get a crawlable landing page at /{lang}/snow/{slug}. Add a town only when its page can
 * say something specific about it (elevation, how snow usually reaches it); thin copies of the same
 * template for many towns count as doorway/scaled-content spam under Google's policies.
 */
export interface City {
  slug: string;
  name: Record<Lang, string>;
  region: Record<Lang, string>;
  lat: number;
  lon: number;
  /** Approximate elevation of the town centre, metres. */
  elevationM: number;
  timeZone: string;
  /** Map zoom for the deep link into the forecast map. */
  zoom: number;
  intro: Record<Lang, string>;
}

export const CITIES: City[] = [
  {
    slug: "hebron",
    name: { ar: "الخليل", en: "Hebron" },
    region: { ar: "جبال الخليل، جنوب الضفة الغربية، فلسطين", en: "Hebron hills, southern West Bank, Palestine" },
    lat: 31.532,
    lon: 35.095,
    elevationM: 930,
    timeZone: "Asia/Hebron",
    zoom: 9,
    intro: {
      ar: "تقع الخليل على ارتفاع نحو 930 مترًا، وهي من أعلى مدن فلسطين، لذلك تكون من أوائل المدن التي يصلها الثلج عندما تترافق المنخفضات الجوية مع كتلة هوائية باردة. المرتفعات المحيطة مثل حلحول أعلى قليلًا وقد يتراكم فيها الثلج حتى عندما يكون الهطول في وسط المدينة مطرًا أو خليطًا.",
      en: "Hebron sits at about 930 m, one of the highest cities in Palestine, so it is often among the first places to see snow when a low-pressure system brings a cold air mass. Nearby heights such as Halhul are a little higher and can collect snow even when the city centre gets rain or a mix.",
    },
  },
  {
    slug: "jerusalem",
    name: { ar: "القدس", en: "Jerusalem" },
    region: { ar: "جبال القدس، فلسطين", en: "Jerusalem hills, Palestine" },
    lat: 31.778,
    lon: 35.235,
    elevationM: 780,
    timeZone: "Asia/Hebron",
    zoom: 9.5,
    intro: {
      ar: "تقع القدس على ارتفاع يتراوح بين نحو 700 و830 مترًا. الثلج فيها أقل تكرارًا من الخليل، ويحتاج عادةً إلى خط ثلج ينخفض إلى ما دون 800 متر تقريبًا. الأحياء المرتفعة قد تبيضّ بينما تبقى الأحياء المنخفضة ممطرة، لذا انتبه للفرق بين خط الثلج وارتفاع حيّك.",
      en: "Jerusalem lies between roughly 700 and 830 m. Snow is less frequent than in Hebron and usually needs the snow line to drop below about 800 m. Higher neighbourhoods can turn white while lower ones stay wet, so compare the forecast snow line with the height of your own area.",
    },
  },
  {
    slug: "ramallah",
    name: { ar: "رام الله", en: "Ramallah" },
    region: { ar: "رام الله والبيرة، وسط الضفة الغربية، فلسطين", en: "Ramallah and al-Bireh, central West Bank, Palestine" },
    lat: 31.903,
    lon: 35.204,
    elevationM: 870,
    timeZone: "Asia/Hebron",
    zoom: 9.5,
    intro: {
      ar: "تقع رام الله والبيرة على ارتفاع نحو 850 إلى 900 متر، فتتساقط فيها الثلوج في المنخفضات الباردة نفسها التي تجلب الثلج إلى القدس والخليل. وتختلف الكميات كثيرًا بين الأحياء بحسب الارتفاع.",
      en: "Ramallah and al-Bireh sit at about 850 to 900 m, so they get snow in the same cold lows that bring it to Jerusalem and Hebron Amounts can differ a lot between neighbourhoods depending on their height.",
    },
  },
];

export function getCity(slug: string): City | undefined {
  return CITIES.find((c) => c.slug === slug);
}

/** Deep link into the map, centred on the town (the app reads ?c=lon,lat&z=zoom). */
export function mapLink(lang: Lang, c: City): string {
  return `/${lang}?c=${c.lon.toFixed(3)},${c.lat.toFixed(3)}&z=${c.zoom}`;
}
