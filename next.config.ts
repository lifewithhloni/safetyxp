import { withSentryConfig } from "@sentry/nextjs";
import type { NextConfig } from "next";

const CONNECT_SRC = [
  "'self'",
  "https://*.supabase.co",
  "https://api.openai.com",
  "https://api.resend.com",
  "https://o4512016090791936.ingest.de.sentry.io",
];

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Development only: the exact origin of NEXT_PUBLIC_SUPABASE_URL, so the browser can reach a
 * local Supabase stack (for example http://127.0.0.1:54321). Production never gets this entry.
 * Only the origin is used (no path or query); plain http is accepted only for a loopback host;
 * an origin already covered by https://*.supabase.co adds nothing. A missing or invalid value
 * adds nothing, so the policy stays as strict as production.
 */
function developmentSupabaseOrigin(): string | null {
  if (process.env.NODE_ENV !== "development") return null;

  const configured = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  if (!configured) {
    console.warn("[csp] NEXT_PUBLIC_SUPABASE_URL is not set; no development Supabase origin was added to connect-src.");
    return null;
  }

  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    console.warn("[csp] NEXT_PUBLIC_SUPABASE_URL is not a valid URL; no development Supabase origin was added to connect-src.");
    return null;
  }

  const isHttps = url.protocol === "https:";
  const isLoopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname);
  if (!isHttps && !isLoopbackHttp) {
    console.warn("[csp] NEXT_PUBLIC_SUPABASE_URL must be https, or http on a loopback host; no development Supabase origin was added to connect-src.");
    return null;
  }

  // Already allowed by https://*.supabase.co (which matches only the default port).
  if (isHttps && url.port === "" && url.hostname.endsWith(".supabase.co")) return null;
  return url.origin;
}

function connectSrc() {
  const origins = new Set(CONNECT_SRC);
  const developmentOrigin = developmentSupabaseOrigin();
  if (developmentOrigin) origins.add(developmentOrigin);
  return `connect-src ${[...origins].join(" ")}`;
}

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000; includeSubDomains; preload",
          },
          {
            key: "Content-Security-Policy",
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline'",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob: https:",
              "font-src 'self' data:",
              connectSrc(),
              "object-src 'none'",
              "frame-ancestors 'none'",
              "base-uri 'self'",
              "form-action 'self'",
              "upgrade-insecure-requests",
            ].join("; "),
          },
        ],
      },
    ];
  },
};

// Upload source maps only from an explicitly opted-in Vercel build with a token present.
// CI alone never enables upload. The token must be a real environment variable:
// .env.sentry-build-plugin is loaded after this file is evaluated, so it cannot enable upload.
const uploadSourceMaps =
  process.env.SENTRY_UPLOAD_SOURCEMAPS === "true" &&
  process.env.VERCEL === "1" &&
  Boolean(process.env.SENTRY_AUTH_TOKEN);

export default withSentryConfig(nextConfig, {
  // For all available options, see:
  // https://www.npmjs.com/package/@sentry/webpack-plugin#options

  org: "lm-media-solutions",

  project: "safetyxp",

  // Only print logs for uploading source maps in CI
  silent: !process.env.CI,

  // For all available options, see:
  // https://docs.sentry.io/platforms/javascript/guides/nextjs/manual-setup/

  // Upload a larger set of source maps for prettier stack traces (increases build time)
  widenClientFileUpload: true,

  // Never send build plugin telemetry to Sentry.
  telemetry: false,

  // Without the explicit upload gate, skip source map generation and upload entirely.
  sourcemaps: {
    disable: !uploadSourceMaps,
  },

  // Create and finalize a Sentry release only for builds that upload source maps.
  release: {
    create: uploadSourceMaps,
    finalize: uploadSourceMaps,
  },

  webpack: {
    // Tree-shaking options for reducing bundle size
    treeshake: {
      // Automatically tree-shake Sentry logger statements to reduce bundle size
      removeDebugLogging: true,
    },
  },
});
