import type { NextConfig } from "next";

// Security-headers audit (2027-01): the live site served no CSP and no
// Permissions-Policy. X-Content-Type-Options, X-Frame-Options and
// Referrer-Policy already come from vercel.json, so they are not duplicated
// here. The CSP is built from what the app actually loads: all scripts/CSS
// are same-origin /_next chunks; the App Router streams RSC flight data
// through INLINE <script> tags, so script-src needs 'unsafe-inline'
// (upgrade path: per-request nonces via middleware, then drop it). All
// client fetches are same-origin /api/*; the workflow executor is
// server-side, so connect-src stays 'self'.
const nextConfig: NextConfig = {
  async headers() {
    // `/:path*` matches "/" as well (path-to-regexp zero-or-more segments).
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'; object-src 'none'" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
