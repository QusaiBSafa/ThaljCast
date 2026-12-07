/**
 * Renders schema.org structured data. A plain <script> is the documented approach for JSON-LD in
 * the App Router (next/dist/docs/01-app/02-guides/json-ld.md); "<" is escaped to prevent injection.
 */
export default function JsonLd({ data }: { data: Record<string, unknown> | Record<string, unknown>[] }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }}
    />
  );
}
