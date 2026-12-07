import Link from "next/link";
import type { Lang } from "@/i18n/dict";
import { CITIES } from "@/lib/cities";
import { SEO_TEXT } from "./seoText";
import styles from "./SeoContent.module.css";

export const SEO_SECTION_ID = "about-forecast";

/**
 * Server-rendered "About this forecast" text, FAQ and links to the town pages.
 *
 * - variant "overlay" (map page): closed by default, opened by any link to `#about-forecast`
 *   (e.g. from the About dialog or the top bar). The map page renders nothing crawlable without it.
 * - variant "inline" (landing pages): always visible.
 */
export default function SeoContent({ lang, variant = "overlay" }: { lang: Lang; variant?: "overlay" | "inline" }) {
  const s = SEO_TEXT[lang];
  const Heading = variant === "overlay" ? "h1" : "h2";
  return (
    <section
      id={variant === "overlay" ? SEO_SECTION_ID : undefined}
      className={variant === "overlay" ? styles.overlay : styles.inline}
      aria-labelledby={`${SEO_SECTION_ID}-h`}
    >
      <div className={styles.inner}>
        {variant === "overlay" && (
          <a className={styles.close} href="#">
            {s.close}
          </a>
        )}
        <Heading id={`${SEO_SECTION_ID}-h`}>{s.heading}</Heading>
        {s.intro.map((p) => (
          <p key={p}>{p}</p>
        ))}

        <h2>{s.townsHeading}</h2>
        <ul className={styles.towns}>
          {CITIES.map((c) => (
            <li key={c.slug}>
              <Link href={`/${lang}/snow/${c.slug}`}>{c.name[lang]}</Link>
            </li>
          ))}
        </ul>

        <h2>{s.faqHeading}</h2>
        <div className={styles.faq}>
          {s.faq.map((f) => (
            <details key={f.q}>
              <summary>{f.q}</summary>
              <p>{f.a}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
