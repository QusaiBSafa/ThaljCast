import { ImageResponse } from "next/og";

export const OG_SIZE = { width: 1200, height: 630 };
export const OG_ALT = "ThaljCast (ثلج كاست): snow and rain forecast map for Palestine and the Levant, ECMWF and GFS, 15 days";

/**
 * Shared social card for /ar and /en. Latin text only: the bundled font has no Arabic glyphs, and
 * the Arabic title and description still show under the image in WhatsApp, Facebook and X previews.
 */
export function renderOgImage() {
  const flakes = [
    [110, 90, 46],
    [1040, 120, 38],
    [980, 470, 56],
    [190, 500, 30],
    [620, 70, 24],
  ];
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          padding: "0 96px",
          background: "linear-gradient(135deg, #0e1522 0%, #16365f 55%, #3d7cc9 100%)",
          color: "#ffffff",
          position: "relative",
        }}
      >
        {flakes.map(([x, y, s]) => (
          <div
            key={`${x}-${y}`}
            style={{ position: "absolute", left: x, top: y, width: s, height: s, borderRadius: s, background: "rgba(255,255,255,0.22)" }}
          />
        ))}
        <div style={{ fontSize: 92, fontWeight: 700, letterSpacing: -2, display: "flex" }}>ThaljCast</div>
        <div style={{ fontSize: 44, marginTop: 12, display: "flex" }}>Snow and rain forecast map</div>
        <div style={{ fontSize: 44, display: "flex" }}>Palestine · Jordan · Lebanon · Syria</div>
        <div style={{ display: "flex", gap: 16, marginTop: 40 }}>
          {["ECMWF", "GFS", "15 days", "Snow line"].map((tag) => (
            <div
              key={tag}
              style={{
                fontSize: 30,
                padding: "8px 22px",
                borderRadius: 999,
                background: "rgba(255,255,255,0.16)",
                border: "2px solid rgba(255,255,255,0.35)",
                display: "flex",
              }}
            >
              {tag}
            </div>
          ))}
        </div>
      </div>
    ),
    OG_SIZE,
  );
}
