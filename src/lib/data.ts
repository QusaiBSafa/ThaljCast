import { cacheLife, cacheTag } from "next/cache";
import demo from "../../public/demo/latest.json";
import { isManifest, type Manifest } from "./manifest";

/**
 * The current forecast manifest. Cached under the "manifest" tag, so the ingest job can refresh it
 * on demand through /api/revalidate; the time-based lifetime is only a safety net.
 *
 * Without MANIFEST_URL (no real data published yet) the built-in synthetic demo is served.
 * If MANIFEST_URL is set but nothing is published there yet (HTTP 404, before the first ingest run)
 * the demo is served too. Any other failure throws, so it is never cached.
 */
export async function getManifest(): Promise<Manifest> {
  "use cache";
  cacheTag("manifest");
  cacheLife({ stale: 60, revalidate: 600, expire: 86400 });

  const url = process.env.MANIFEST_URL;
  if (!url) return demo as unknown as Manifest;

  const res = await fetch(url);
  if (res.status === 404) return demo as unknown as Manifest;
  if (!res.ok) throw new Error(`manifest request failed: HTTP ${res.status}`);
  const json: unknown = await res.json();
  if (!isManifest(json)) throw new Error("manifest has an unexpected shape");
  return json;
}
