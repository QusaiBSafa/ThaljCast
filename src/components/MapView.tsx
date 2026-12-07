"use client";

import { useEffect, useRef } from "react";
import * as maplibregl from "maplibre-gl";
import { setWorkerUrl } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import type { Lang } from "@/i18n/dict";
import type { Theme } from "@/overlay/palette";
import type { FieldRenderer } from "@/overlay/render";
import { buildStyle } from "./mapStyle";

export interface FlyTarget {
  id: number;
  lng: number;
  lat: number;
  zoom?: number;
}

interface Props {
  lang: Lang;
  theme: Theme;
  renderer: FieldRenderer | null;
  /** The pre-rendered overlay image for the current step. */
  image: ImageData | null;
  domain: { lat: [number, number]; lon: [number, number] };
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
  // Latest props for use inside long-lived map callbacks
  const latest = useRef(p);
  useEffect(() => {
    latest.current = p;
  });

  const applyOverlay = () => {
    const m = map.current;
    const { renderer, image } = latest.current;
    if (!m || !renderer || !m.isStyleLoaded()) return;
    let src = m.getSource(SRC) as maplibregl.ImageSource | undefined;
    if (!src) {
      m.addSource(SRC, { type: "image", coordinates: renderer.coordinates });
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
    if (image) src.updateImage({ image, coordinates: renderer.coordinates });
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
    m.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: "Open-Meteo · ECMWF · NOAA" }), "bottom-right");
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
    m.on("style.load", applyOverlay);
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

  // Basemap follows theme and language
  useEffect(() => {
    let cancelled = false;
    buildStyle(p.theme, p.lang).then((style) => {
      if (!cancelled && map.current) map.current.setStyle(style, { diff: false });
    });
    return () => {
      cancelled = true;
    };
  }, [p.theme, p.lang]);

  // New overlay image or geometry
  useEffect(applyOverlay, [p.image, p.renderer]);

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
