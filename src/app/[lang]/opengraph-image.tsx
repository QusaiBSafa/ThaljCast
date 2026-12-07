import { LOCALES } from "@/i18n/dict";
import { OG_ALT, renderOgImage } from "./og";

export const alt = OG_ALT;
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function Image() {
  return renderOgImage();
}

export function generateStaticParams() {
  return LOCALES.map((lang) => ({ lang }));
}
