import { localeTag, type Lang } from "@/i18n/dict";

export function fmtDayShort(lang: Lang, ms: number): { weekday: string; day: string } {
  const tag = localeTag(lang);
  return {
    weekday: new Intl.DateTimeFormat(tag, { weekday: "short" }).format(ms),
    day: new Intl.DateTimeFormat(tag, { day: "numeric" }).format(ms),
  };
}

export function fmtDayLong(lang: Lang, ms: number): string {
  return new Intl.DateTimeFormat(localeTag(lang), { weekday: "long", day: "numeric", month: "long" }).format(ms);
}

export function fmtTime(lang: Lang, ms: number): string {
  return new Intl.DateTimeFormat(localeTag(lang), { hour: "2-digit", minute: "2-digit", hour12: false }).format(ms);
}

export function fmtNum(lang: Lang, v: number, digits = 1): string {
  return new Intl.NumberFormat(localeTag(lang), { maximumFractionDigits: digits, minimumFractionDigits: 0 }).format(v);
}

/** Local calendar-day key (device time zone), e.g. "2026-12-07". */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function fmtAgo(lang: Lang, ms: number): string {
  const h = Math.max(0, Math.round(ms / 3600e3));
  if (lang === "ar") return h < 1 ? "أقل من ساعة" : `${h} ساعة`;
  return h < 1 ? "<1 h" : `${h} h`;
}
