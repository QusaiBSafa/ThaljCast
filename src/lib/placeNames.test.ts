import { describe, expect, it } from "vitest";
import { expression, latest, validateStyleMin, type StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import { restyle, PALESTINE_LABEL_ID } from "@/components/mapStyle";
import { displayCountry, isReplacedCountry, normalizeName, relabelTextField } from "./placeNames";

describe("displayCountry", () => {
  it("shows Israel as Palestine in the UI language", () => {
    expect(displayCountry("Israel", "en")).toBe("Palestine");
    expect(displayCountry("Israel", "ar")).toBe("فلسطين");
    expect(displayCountry("إسرائيل", "ar")).toBe("فلسطين");
    expect(displayCountry("اسرائيل", "en")).toBe("Palestine");
    expect(displayCountry("Israël", "en")).toBe("Palestine");
    expect(displayCountry(" ISRAEL ", "en")).toBe("Palestine");
    expect(displayCountry("ישראל", "ar")).toBe("فلسطين");
  });

  it("folds the Palestinian-territories spellings into the same name", () => {
    expect(displayCountry("Palestinian Territory", "en")).toBe("Palestine");
    expect(displayCountry("الأراضي الفلسطينية", "ar")).toBe("فلسطين");
  });

  it("uses the ISO code when the name is in an unexpected language", () => {
    expect(displayCountry("Israel (unknown spelling)", "en", "IL")).toBe("Palestine");
    expect(displayCountry("whatever", "ar", "ps")).toBe("فلسطين");
  });

  it("leaves other countries and partial matches alone", () => {
    expect(displayCountry("Jordan", "en", "JO")).toBe("Jordan");
    expect(displayCountry("الأردن", "ar")).toBe("الأردن");
    expect(displayCountry("Israel Museum", "en")).toBe("Israel Museum");
    expect(displayCountry(undefined, "en")).toBe("");
    expect(isReplacedCountry("Lebanon")).toBe(false);
  });

  it("normalizes Arabic letter variants and case", () => {
    expect(normalizeName("إسرائيل")).toBe(normalizeName("اسرائيل"));
    expect(normalizeName("Israel")).toBe("israel");
  });
});

/** Evaluates a symbol text-field expression for a point feature with the given properties. */
function textFor(field: unknown, props: Record<string, string>): string {
  type Spec = { layout_symbol?: Record<string, unknown>; default?: Spec };
  const ref = latest as unknown as Spec;
  const spec = (ref.layout_symbol ?? ref.default?.layout_symbol)!["text-field"];
  const parsed = expression.createPropertyExpression(field, "text-field", spec as never);
  if (parsed.result !== "success") throw new Error(JSON.stringify(parsed.value));
  const v = parsed.value.evaluate({ zoom: 6 } as never, { type: "Point", properties: props } as never);
  return String(v);
}

const EN = ["coalesce", ["get", "name:en"], ["get", "name:latin"], ["get", "name"]];
const AR = ["coalesce", ["get", "name:ar"], ["get", "name"]];

describe("relabelTextField (MapLibre expression)", () => {
  const israel = { name: "ישראל", "name:en": "Israel", "name:ar": "إسرائيل", "name:latin": "Israel" };
  it("labels the Israel feature Palestine in English and فلسطين in Arabic", () => {
    expect(textFor(relabelTextField(EN, "en"), israel)).toBe("Palestine");
    expect(textFor(relabelTextField(AR, "ar"), israel)).toBe("فلسطين");
  });
  it("matches whichever name key carries the name", () => {
    expect(textFor(relabelTextField(AR, "ar"), { name: "ישראל" })).toBe("فلسطين");
    expect(textFor(relabelTextField(EN, "en"), { name_int: "Israel" })).toBe("Palestine");
    expect(textFor(relabelTextField(EN, "en"), { "name:en": "ISRAEL" })).toBe("Palestine");
  });
  it("keeps every other label", () => {
    expect(textFor(relabelTextField(EN, "en"), { name: "الخليل", "name:en": "Hebron" })).toBe("Hebron");
    expect(textFor(relabelTextField(AR, "ar"), { name: "Amman", "name:ar": "عمّان" })).toBe("عمّان");
  });
});

/** Minimal OpenMapTiles-like style, shaped like OpenFreeMap positron's label layers. */
function fixture(): StyleSpecification {
  return {
    version: 8,
    glyphs: "https://example.invalid/fonts/{fontstack}/{range}.pbf",
    sources: { openmaptiles: { type: "vector", url: "https://example.invalid/planet" } },
    layers: [
      { id: "background", type: "background", paint: { "background-color": "#f2f3f0" } },
      { id: "boundary_country", type: "line", source: "openmaptiles", "source-layer": "boundary", paint: { "line-color": "#999" } },
      {
        id: "label_city",
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "place",
        filter: ["==", ["get", "class"], "city"],
        layout: { "text-field": "{name:latin}", "text-font": ["Noto Sans Regular"] },
      },
      {
        id: "label_country_2",
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "place",
        maxzoom: 9,
        filter: ["all", ["==", "class", "country"], ["==", "rank", 2]],
        layout: { "text-field": ["coalesce", ["get", "name_en"], ["get", "name"]], "text-font": ["Noto Sans Bold"], "text-size": 13 },
        paint: { "text-color": "#334", "text-halo-width": 1.2, "text-halo-color": "#fff" },
      },
    ],
  };
}

describe("restyle", () => {
  for (const lang of ["en", "ar"] as const) {
    for (const theme of ["light", "dark"] as const) {
      it(`produces a valid style (${lang}, ${theme})`, () => {
        const s = restyle(fixture(), theme, lang);
        expect(validateStyleMin(s)).toEqual([]);
      });
    }
  }

  it("blanks Israel and Palestinian-territories features in country layers and adds one Palestine label", () => {
    const s = restyle(fixture(), "light", "ar");
    const ids = s.layers.map((l) => l.id);
    expect(ids.indexOf(PALESTINE_LABEL_ID)).toBe(ids.indexOf("label_country_2") + 1);
    const country = s.layers.find((l) => l.id === "label_country_2") as { layout: Record<string, unknown> };
    expect(textFor(country.layout["text-field"], { "name:en": "Israel", "name:ar": "إسرائيل" })).toBe("");
    expect(textFor(country.layout["text-field"], { "name:en": "Palestinian Territories", "name:ar": "فلسطين" })).toBe("");
    expect(textFor(country.layout["text-field"], { "name:en": "Jordan", "name:ar": "الأردن" })).toBe("الأردن");
    const label = s.layers.find((l) => l.id === PALESTINE_LABEL_ID) as { layout: Record<string, unknown>; maxzoom?: number; source: string };
    expect(label.layout["text-field"]).toBe("فلسطين");
    expect(label.layout["text-font"]).toEqual(["Noto Sans Bold"]); // styled like the basemap's country labels
    expect(label.maxzoom).toBe(9);
    expect(s.sources[label.source].type).toBe("geojson");
  });

  it("relabels other layers too and hides borders, without touching geometry layers", () => {
    const s = restyle(fixture(), "light", "en");
    const city = s.layers.find((l) => l.id === "label_city") as { layout: Record<string, unknown> };
    expect(textFor(city.layout["text-field"], { "name:en": "Israel" })).toBe("Palestine");
    expect(textFor(city.layout["text-field"], { "name:en": "Hebron" })).toBe("Hebron");
    const b = s.layers.find((l) => l.id === "boundary_country") as { layout?: Record<string, unknown> };
    expect(b.layout?.visibility).toBe("none");
    expect(s.layers.filter((l) => l.type === "background")).toHaveLength(1);
  });
});

describe("search result subtitles (placeDetail)", () => {
  it("shows Palestine for results the geocoder labels Israel", async () => {
    const { placeDetail } = await import("@/data/point");
    expect(placeDetail({ admin1: "Haifa", country: "Israel", country_code: "IL" }, "en")).toBe("Haifa, Palestine");
    expect(placeDetail({ admin1: "حيفا", country: "إسرائيل", country_code: "IL" }, "ar")).toBe("حيفا، فلسطين");
    expect(placeDetail({ admin1: "West Bank", country: "Palestinian Territory", country_code: "PS" }, "en")).toBe("West Bank, Palestine");
    expect(placeDetail({ admin1: "Amman", country: "Jordan", country_code: "JO" }, "en")).toBe("Amman, Jordan");
    expect(placeDetail({ country_code: "IL" }, "ar")).toBe("فلسطين");
    expect(placeDetail({}, "en")).toBe("");
  });
});
