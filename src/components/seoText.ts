import type { Lang } from "@/i18n/dict";

/**
 * Crawlable copy for the "About this forecast" section and the FAQ. Written for people first:
 * every answer must stay true for the app as built. Keep both languages in step.
 */
export interface Faq {
  q: string;
  a: string;
}

export const SEO_TEXT: Record<
  Lang,
  { heading: string; intro: string[]; faqHeading: string; faq: Faq[]; townsHeading: string; close: string; official: string }
> = {
  ar: {
    heading: "توقعات الثلج والمطر في فلسطين وبلاد الشام",
    intro: [
      "ثلج كاست خريطة مجانية تعرض توقعات الثلج والأمطار في فلسطين والأردن ولبنان وسوريا حتى 15 يومًا قادمة. تأتي الأرقام من نموذجين عالميين للطقس: ECMWF الأوروبي وGFS الأمريكي، ويمكنك التبديل بينهما ومقارنة ما يتوقعه كل منهما.",
      "اختر طبقة الثلج أو المطر، وحرّك الشريط الزمني لترى كل فترة توقع أو المجموع من الآن، وانقر على أي بلدة لترى توقعات ذلك الموقع وارتفاعه وخط الثلج المتوقع. يمكنك أيضًا رسم منطقة على الخريطة لمعرفة متوسط الثلج أو المطر فيها.",
    ],
    faqHeading: "أسئلة شائعة",
    faq: [
      {
        q: "هل سيتساقط الثلج في فلسطين هذا الأسبوع؟",
        a: "افتح الخريطة على طبقة الثلج وحرّك الشريط الزمني. الأيام التي تحمل علامة الثلج هي التي يتوقع فيها أحد النموذجين ثلجًا في مكان ما من المنطقة. انقر على بلدتك لترى الكمية المتوقعة عند ارتفاعها، وقارن بين ECMWF وGFS: عندما يتفقان تكون التوقعات أكثر ثقة.",
      },
      {
        q: "ما الفرق بين نموذج ECMWF ونموذج GFS؟",
        a: "ECMWF هو نموذج المركز الأوروبي للتنبؤات الجوية متوسطة المدى، وGFS هو النموذج العالمي للإدارة الوطنية للمحيطات والغلاف الجوي الأمريكية (NOAA). كلاهما يغطي العالم بدقة نحو 25 كم في هذه الخريطة. يختلفان أحيانًا في توقيت المنخفض الجوي ومساره وفي برودة الكتلة الهوائية، لذلك من المفيد مقارنتهما.",
      },
      {
        q: "إلى أي مدى يمكن الوثوق بتوقعات الثلج بعد أسبوع؟",
        a: "التوقعات لأول ثلاثة أيام هي الأكثر دقة، وتبقى مفيدة حتى نحو سبعة أيام. بعد ذلك تتغير النماذج كثيرًا من تشغيل إلى آخر، لذلك تعرض الخريطة الأيام من 8 إلى 15 كمناطق تقريبية فقط («محتمل» و«غزير على الأرجح»). لا تعتمد على يوم بعيد لاتخاذ قرار.",
      },
      {
        q: "ما هو خط الثلج ولماذا يهم؟",
        a: "خط الثلج هو الارتفاع الذي يبدأ فوقه الهطول بالتساقط ثلجًا بدل المطر. نقدّره بنحو 300 متر تحت مستوى التجمد في النموذج. إذا كان خط الثلج 800 متر مثلًا، فقد تثلج على مرتفعات الخليل ورام الله بينما تمطر في أريحا والأغوار والساحل.",
      },
      {
        q: "هل تغطي الخريطة الأردن ولبنان وسوريا؟",
        a: "نعم. تغطي الخريطة فلسطين والأردن ولبنان وسوريا وأجزاء من سيناء وجنوب تركيا، بما في ذلك جبل الشيخ وجبال لبنان ومرتفعات عمّان وعجلون والطفيلة والشراه.",
      },
      {
        q: "كم مرة يتم تحديث التوقعات؟",
        a: "يعمل كل نموذج عدة مرات في اليوم. نتحقق من وجود تشغيل جديد بانتظام وننشره عند اكتماله، ويظهر في أعلى الخريطة وقت التشغيل ومتى تم التحديث.",
      },
      {
        q: "هل هذه نشرة رسمية؟",
        a: "لا. ثلج كاست يعرض مخرجات نماذج الطقس كما هي لمساعدتك على الفهم والتخطيط. للتحذيرات الرسمية وإغلاق الطرق وتعطيل الدوام تابع دائرة الأرصاد الجوية الفلسطينية ودائرة الأرصاد الجوية الأردنية والجهات الرسمية في بلدك.",
      },
    ],
    townsHeading: "توقعات الثلج حسب المدينة",
    close: "العودة إلى الخريطة",
    official: "للتحذيرات الرسمية تابع دائرة الأرصاد الجوية في بلدك.",
  },
  en: {
    heading: "Snow and rain forecast for Palestine and the Levant",
    intro: [
      "ThaljCast is a free map of snow and rain forecasts for Palestine, Jordan, Lebanon and Syria up to 15 days ahead. The numbers come from two global weather models, the European ECMWF and the American GFS, and you can switch between them to compare.",
      "Pick the snow or rain layer, move the timeline to see each forecast step or the total from now, and tap any town for a forecast at that spot, its elevation and the expected snow line. You can also draw an area on the map to get its average snow or rain.",
    ],
    faqHeading: "Frequently asked questions",
    faq: [
      {
        q: "Will it snow in Palestine this week?",
        a: "Open the map on the snow layer and move the timeline. Days with a snow marker are days when a model expects snow somewhere in the region. Tap your town to see the amount at its elevation, and compare ECMWF with GFS: when they agree, the forecast is more reliable.",
      },
      {
        q: "What is the difference between ECMWF and GFS?",
        a: "ECMWF is the model of the European Centre for Medium-Range Weather Forecasts; GFS is the Global Forecast System run by the US agency NOAA. Both cover the whole globe, shown here on a grid of about 25 km. They often differ on the timing and track of a low and on how cold the air mass is, which is why comparing them helps.",
      },
      {
        q: "How reliable is a snow forecast more than a week ahead?",
        a: "The first three days are the most accurate and the forecast stays useful to about seven days. After that the models change a lot from run to run, so the map shows days 8 to 15 only as rough zones (\"possible\" and \"likely heavy\"). Don't make decisions on a far-off day.",
      },
      {
        q: "What is the snow line and why does it matter?",
        a: "The snow line is the height above which precipitation falls as snow instead of rain. We estimate it as about 300 m below the model's freezing level. With a snow line of 800 m, for example, the hills of Hebron and Ramallah can get snow while Jericho, the Jordan Valley and the coast get rain.",
      },
      {
        q: "Does the map cover Jordan, Lebanon and Syria?",
        a: "Yes. It covers Palestine, Jordan, Lebanon, Syria and parts of Sinai and southern Turkey, including Mount Hermon, the Lebanon mountains and the highlands of Amman, Ajloun, Tafilah and Shoubak.",
      },
      {
        q: "How often is the forecast updated?",
        a: "Each model runs several times a day. We check for new runs regularly and publish each one once it is complete; the top of the map shows the run time and when it was updated.",
      },
      {
        q: "Is this an official forecast?",
        a: "No. ThaljCast shows weather model output as it is, to help you understand and plan. For official warnings, road closures and school or office closures, follow the Palestinian Meteorological Department, the Jordan Meteorological Department and the authorities where you live.",
      },
    ],
    townsHeading: "Snow forecast by town",
    close: "Back to the map",
    official: "For official warnings, follow your national meteorological service.",
  },
};
