import { timingSafeEqual } from "node:crypto";
import { revalidateTag } from "next/cache";

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Called by the ingest job after it publishes a new run. Refreshes the cached manifest. */
export async function POST(request: Request) {
  const secret = process.env.REVALIDATE_SECRET;
  if (!secret) return Response.json({ error: "revalidation is not configured" }, { status: 503 });
  const given = request.headers.get("x-revalidate-secret") ?? "";
  if (!safeEqual(given, secret)) return Response.json({ error: "unauthorized" }, { status: 401 });
  revalidateTag("manifest", "max");
  return Response.json({ revalidated: true });
}
