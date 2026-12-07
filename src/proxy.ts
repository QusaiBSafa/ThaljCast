import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { LOCALES } from "./i18n/dict";

/** Sends "/" (and any path without a language) to /ar or /en based on the browser's language. */
export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (LOCALES.some((l) => pathname === `/${l}` || pathname.startsWith(`/${l}/`))) return;
  const header = request.headers.get("accept-language") ?? "";
  const first = header.split(",")[0]?.trim().toLowerCase() ?? "";
  const lang = first.startsWith("ar") ? "ar" : "en";
  const url = request.nextUrl.clone();
  url.pathname = `/${lang}${pathname === "/" ? "" : pathname}`;
  return NextResponse.redirect(url);
}

export const config = {
  // Skip API routes, Next internals, demo data and any file with an extension
  matcher: ["/((?!api|_next|demo|.*\\..*).*)"],
};
