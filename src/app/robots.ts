import type { MetadataRoute } from "next";
import { absUrl } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      // API responses are data, not pages. Forecast tiles under /demo and Blob stay crawlable
      // because the rendered map needs them.
      disallow: ["/api/"],
    },
    sitemap: absUrl("/sitemap.xml"),
  };
}
