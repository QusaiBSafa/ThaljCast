import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { modelSupportsLayer, type ModelId } from "@/lib/models";
import TopBar, { type Freshness } from "./TopBar";

const domain = { lat: [27.5, 37] as [number, number], lon: [32.5, 40] as [number, number] };
const manifestModels: Partial<Record<ModelId, { layers?: string[] }>> = { ecmwf: {}, gfs: {}, icon: {}, gem: { layers: ["rain"] } };

function render(opts: { lang?: "en" | "ar"; layer?: "snow" | "rain"; models?: ModelId[]; model?: ModelId; fresh?: Freshness }) {
  const layer = opts.layer ?? "snow";
  return renderToStaticMarkup(
    createElement(TopBar, {
      lang: opts.lang ?? "en",
      langHref: "/ar",
      layer,
      onLayer: () => {},
      model: opts.model ?? "ecmwf",
      models: opts.models ?? ["ecmwf", "gfs", "icon", "gem"],
      supports: (m: ModelId) => modelSupportsLayer(manifestModels[m], layer),
      onModel: () => {},
      fresh: opts.fresh ?? { kind: "ok", text: "ECMWF 00Z · 5 h ago" },
      theme: "light",
      onTheme: () => {},
      onAbout: () => {},
      domain,
      onPlace: () => {},
    }),
  );
}

const segLabels = (html: string): string[] => {
  const seg = /<div class="seg model-seg[^"]*"[^>]*>(.*?)<\/div>/.exec(html)?.[1] ?? "";
  return [...seg.matchAll(/<button[^>]*role="radio"[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
};

describe("TopBar model picker", () => {
  it("rain layer: four models in order", () => {
    expect(segLabels(render({ layer: "rain" }))).toEqual(["ECMWF", "GFS", "ICON", "GEM"]);
  });

  it("snow layer: the rain-only model is hidden, not offered", () => {
    expect(segLabels(render({ layer: "snow" }))).toEqual(["ECMWF", "GFS", "ICON"]);
  });

  it("three or more models get the phone picker pill and the wide-screen control is marked for hiding on phones", () => {
    const html = render({});
    expect(html).toContain('class="pill model-pill"');
    expect(html).toContain('model-seg many');
    expect(html).toContain("Choose model: ECMWF");
  });

  it("two models (production) keep today's control: no picker pill, control stays on phones", () => {
    const html = render({ models: ["ecmwf", "gfs"] });
    expect(html).not.toContain("model-pill");
    expect(html).not.toContain("model-seg many");
    expect(segLabels(html)).toEqual(["ECMWF", "GFS"]);
  });

  it("freshness pill: every model gets a row, the active one is marked, and more than two use the compact layout", () => {
    const items = (["ecmwf", "gfs", "icon", "gem"] as ModelId[]).map((m) => ({ model: m, kind: "ok" as const, text: `${m} 00Z · 5 h ago`, title: m }));
    const html = render({ fresh: { kind: "ok", text: "", items }, model: "icon" });
    expect(html).toContain("pill fresh multi many");
    expect(html.match(/fresh-row ok/g)).toHaveLength(4);
    expect(html).toContain("fresh-row ok active");
    const two = render({ fresh: { kind: "ok", text: "", items: items.slice(0, 2) } });
    expect(two).toContain("pill fresh multi");
    expect(two).not.toContain("multi many");
  });

  it("Arabic labels come from the dictionary", () => {
    expect(render({ lang: "ar", layer: "rain" })).toContain("اختر النموذج");
  });
});
