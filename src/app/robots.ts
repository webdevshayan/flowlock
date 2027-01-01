import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site-url";

/**
 * robots.txt: only the landing page is public content. Workflows and runs
 * are private to their creator (auth required), so their surfaces and the
 * API are disallowed.
 */
export const dynamic = "force-dynamic";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: ["/api", "/workflows", "/runs", "/signin"],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
