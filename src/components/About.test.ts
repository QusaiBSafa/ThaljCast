import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { t } from "@/i18n/dict";
import { attributionInfo } from "@/lib/attribution";
import About from "./About";

const render = (lang: "en" | "ar", attribution: Parameters<typeof attributionInfo>[0]) =>
  renderToStaticMarkup(createElement(About, { lang, demo: false, onClose: () => {}, attribution: attributionInfo(attribution) }));

const decode = (html: string) => html.replace(/&amp;/g, "&").replace(/&#x27;/g, "'");

describe("About credits", () => {
  const open = { generatedAt: "2026-12-08T10:00:00Z", attribution: ["open-meteo", "ecmwf", "noaa"] };
  const direct = { generatedAt: "2026-12-08T10:00:00Z", attribution: ["ecmwf", "noaa"] };

  it("is unchanged for an Open-Meteo manifest", () => {
    for (const lang of ["en", "ar"] as const) {
      const html = decode(render(lang, open));
      expect(html).toContain(t(lang, "attrib.openmeteo"));
      expect(html).toContain(t(lang, "attrib.ecmwf"));
      expect(html).toContain(t(lang, "attrib.noaa"));
      expect(html).toContain(t(lang, "attrib.map"));
      expect(html).not.toContain(t(lang, "attrib.openmeteo.popup"));
    }
  });

  it("is unchanged for the demo dataset (attribution lists no data source)", () => {
    const html = decode(render("en", { generatedAt: "2026-01-01T00:00:00Z", demo: true, attribution: ["demo"] }));
    expect(html).toContain(t("en", "attrib.openmeteo"));
  });

  it("credits ECMWF and NOAA, says the data was modified, and keeps Open-Meteo for the popup (EN)", () => {
    const html = decode(render("en", direct));
    expect(html).toContain("based on data and products of the European Centre for Medium-Range Weather Forecasts (ECMWF)");
    expect(html).toContain("© 2026 ECMWF");
    expect(html).toContain("ThaljCast has modified the data");
    expect(html).toContain("NOAA does not endorse ThaljCast");
    expect(html).toContain("Point forecasts in the popup: Open-Meteo (CC BY 4.0).");
    expect(html).not.toContain(t("en", "attrib.openmeteo"));
  });

  it("does the same in Arabic", () => {
    const html = decode(render("ar", direct));
    expect(html).toContain("المركز الأوروبي للتنبؤات الجوية متوسطة المدى (ECMWF)");
    expect(html).toContain("© 2026 ECMWF");
    expect(html).toContain("أجرى ثلج كاست تعديلات على البيانات");
    expect(html).toContain("ولا تؤيّد NOAA");
    expect(html).toContain("Open-Meteo (CC BY 4.0)");
    expect(html).not.toContain(t("ar", "attrib.openmeteo"));
  });

  it("omits the NOAA line when only ECMWF is credited", () => {
    const html = decode(render("en", { generatedAt: "2026-12-08T10:00:00Z", attribution: ["ecmwf"] }));
    expect(html).toContain("© 2026 ECMWF");
    expect(html).not.toContain("NOAA/NCEP Global Forecast System");
  });

  it("credits DWD and ECCC only when the manifest lists them, with the modification and no-endorsement notes", () => {
    const four = decode(render("en", { generatedAt: "2026-12-08T10:00:00Z", attribution: ["ecmwf", "noaa", "dwd", "eccc"] }));
    expect(four).toContain("Deutscher Wetterdienst (DWD)");
    expect(four).toContain("DWD does not endorse ThaljCast");
    expect(four).toContain("Data Server End-use Licence of Environment and Climate Change Canada");
    expect(four).toContain("ECCC does not endorse ThaljCast");
    const two = decode(render("en", direct));
    expect(two).not.toContain("Deutscher Wetterdienst");
    expect(two).not.toContain("Environment and Climate Change Canada");
    const ar = decode(render("ar", { generatedAt: "2026-12-08T10:00:00Z", attribution: ["dwd", "eccc"] }));
    expect(ar).toContain("Deutscher Wetterdienst");
    expect(ar).toContain("Environment and Climate Change Canada");
  });
});
