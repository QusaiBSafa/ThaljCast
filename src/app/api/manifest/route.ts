import { getManifest } from "@/lib/data";

export async function GET() {
  try {
    return Response.json(await getManifest(), {
      headers: { "Cache-Control": "public, max-age=60, stale-while-revalidate=600" },
    });
  } catch {
    return Response.json({ error: "forecast manifest unavailable" }, { status: 502 });
  }
}
