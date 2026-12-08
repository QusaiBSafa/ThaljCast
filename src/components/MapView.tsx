"use client";

import { useEffect, useRef } from "react";
import * as maplibregl from "maplibre-gl";
import { setWorkerUrl } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import type { Lang } from "@/i18n/dict";
import type { Theme } from "@/overlay/palette";
import type { ContourCollection } from "@/overlay/contours";
import { applyVectorOverlay, removeVectorOverlay } from "@/overlay/vectorLayer";
import { buildStyle } from "./mapStyle";

type Corners = [[number, number], [number, number], [number, number], [number, number]];

/** What to draw: vector contour bands (default) or the raster fallback image. */
export type OverlayInput =
  | { kind: "vector"; data: ContourCollection | null; colors: string[] }
  | { kind: "raster"; image: ImageData | null; coordinates: Corners };

export interface FlyTarget {
  id: number;
  lng: number;
  lat: number;
  zoom?: number;
}

interface Props {
  lang: Lang;
  theme: Theme;
  overlay: OverlayInput | null;
  domain: { lat: [number, number]; lon: [number, number] };
  /** Custom attribution text of the map control (see lib/attribution.ts). */
  attribution: string;
  marker: { lng: number; lat: number } | null;
  flyTo: FlyTarget | null;
  initialView: { lng: number; lat: number; zoom: number };
  onClickPoint: (lng: number, lat: number) => void;
  onMap: (map: maplibregl.Map | null) => void;
  onMoveEnd: (view: { lng: number; lat: number; zoom: number }) => void;
}

const SRC = "forecast-field";
const LYR = "forecast-field";

export default function MapView(p: Props) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const markerRef = useRef<maplibregl.Marker | null>(null);
  /** The attribution control and the text it was built with (MapLibre fixes the text at construction). */
  const attrControl = useRef<{ control: maplibregl.AttributionControl; text: string } | null>(null);
  /** True between a style's "style.load" and the next setStyle(): sources and layers can be added. */
  const styleReady = useRef(false);
  // Latest props for use inside long-lived map callbacks
  const latest = useRef(p);
  useEffect(() => {
    latest.current = p;
  });

  const applyOverlay = () => {
    const m = map.current;
    const { overlay } = latest.current;
    // Not isStyleLoaded(): that stays false while basemap tiles load, which after a style swap would
    // leave the map without an overlay until the next time step.
    if (!m || !overlay || !styleReady.current) return;
    if (overlay.kind === "vector") {
      if (m.getLayer(LYR)) m.removeLayer(LYR);
      if (m.getSource(SRC)) m.removeSource(SRC);
      applyVectorOverlay(m, overlay.data, overlay.colors);
      return;
    }
    removeVectorOverlay(m);
    let src = m.getSource(SRC) as maplibregl.ImageSource | undefined;
    if (!src) {
      m.addSource(SRC, { type: "image", coordinates: overlay.coordinates });
      src = m.getSource(SRC) as maplibregl.ImageSource;
    }
    if (!m.getLayer(LYR)) {
      // Under the first label layer, so place names stay readable on top of the forecast
      const firstSymbol = m.getStyle().layers.find((l) => l.type === "symbol")?.id;
      m.addLayer(
        { id: LYR, type: "raster", source: SRC, paint: { "raster-opacity": 1, "raster-fade-duration": 0, "raster-resampling": "linear" } },
        firstSymbol,
      );
    }
    if (overlay.image) src.updateImage({ image: overlay.image, coordinates: overlay.coordinates });
  };

  // Create the map once
  useEffect(() => {
    if (!box.current) return;
    const { initialView, domain } = latest.current;
    setWorkerUrl(new URL("/maplibre/maplibre-gl-worker.mjs", window.location.origin).href);
    const m = new maplibregl.Map({
      container: box.current,
      style: { version: 8, sources: {}, layers: [{ id: "bg", type: "background", paint: { "background-color": "#e8edf3" } }] },
      center: [initialView.lng, initialView.lat],
      zoom: initialView.zoom,
      minZoom: 4.5,
      maxZoom: 12,
      maxBounds: [domain.lon[0] - 3, domain.lat[0] - 3, domain.lon[1] + 3, domain.lat[1] + 3],
      attributionControl: false,
      dragRotate: false,
      pitchWithRotate: false,
    });
    m.touchZoomRotate.disableRotation();
    m.keyboard.disableRotation();
    const attrText = latest.current.attribution;
    const attr = new maplibregl.AttributionControl({ compact: true, customAttribution: attrText });
    m.addControl(attr, "bottom-right");
    attrControl.current = { control: attr, text: attrText };
    // On the end side, away from the banners that stack on the start side (left in English, right in Arabic)
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), latest.current.lang === "ar" ? "top-left" : "top-right");
    m.on("style.load", () => {
      styleReady.current = true;
      applyOverlay();
    });
    m.on("click", (e) => latest.current.onClickPoint(e.lngLat.lng, e.lngLat.lat));
    m.on("moveend", () => {
      const c = m.getCenter();
      latest.current.onMoveEnd({ lng: c.lng, lat: c.lat, zoom: m.getZoom() });
    });
    map.current = m;
    latest.current.onMap(m);
    return () => {
      markerRef.current?.remove();
      latest.current.onMap(null);
      m.remove();
      map.current = null;
    };
  }, []);

  // The credit follows the manifest (it can change from Open-Meteo to direct sources while the page is open)
  useEffect(() => {
    const m = map.current;
    const cur = attrControl.current;
    if (!m || !cur || cur.text === p.attribution) return;
    m.removeControl(cur.control);
    const control = new maplibregl.AttributionControl({ compact: true, customAttribution: p.attribution });
    m.addControl(control, "bottom-right");
    attrControl.current = { control, text: p.attribution };
  }, [p.attribution]);

  // Basemap follows theme and language
  useEffect(() => {
    let cancelled = false;
    buildStyle(p.theme, p.lang).then((style) => {
      if (!cancelled && map.current) {
        styleReady.current = false;
        map.current.setStyle(style, { diff: false });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [p.theme, p.lang]);

  // New overlay data
  useEffect(applyOverlay, [p.overlay]);

  // Fly-to requests
  useEffect(() => {
    if (p.flyTo && map.current) {
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      map.current.flyTo({ center: [p.flyTo.lng, p.flyTo.lat], zoom: p.flyTo.zoom ?? Math.max(map.current.getZoom(), 8), animate: !reduce });
    }
  }, [p.flyTo]);

  // Marker for the selected point
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    if (!p.marker) {
      markerRef.current?.remove();
      markerRef.current = null;
      return;
    }
    if (!markerRef.current) {
      const el = document.createElement("div");
      el.className = "pin";
      markerRef.current = new maplibregl.Marker({ element: el }).setLngLat([p.marker.lng, p.marker.lat]).addTo(m);
    } else markerRef.current.setLngLat([p.marker.lng, p.marker.lat]);
  }, [p.marker]);

  return <div ref={box} className="map" role="application" aria-label="Map" />;
}
