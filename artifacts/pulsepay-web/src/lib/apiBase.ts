/**
 * Where API requests go.
 *
 * Extracted from `queryClient.ts` so that the admin header provider can read it
 * without importing the query client, which imports the header provider back — a
 * cycle that ESM tolerates and nobody should have to reason about.
 *
 * Two deployments, two situations:
 *
 *   • The customer app is served by the same process that serves the API, so
 *     relative URLs are correct and no CORS is involved.
 *   • The admin console is a static build on its own origin, so it must name the API
 *     origin explicitly, and every request is cross-origin with credentials.
 *
 * `VITE_API_BASE_URL` overrides both, for a preview or staging deployment pointed at
 * a specific backend.
 */

const envBase = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/$/, "");
const hostname = typeof window !== "undefined" ? window.location.hostname : "";

/** Hosts where the API and the frontend share an origin — use relative URLs. */
const isSameOriginBackend =
  hostname === "localhost" ||
  hostname === "127.0.0.1" ||
  hostname === "pulsepay.com.ng" ||
  hostname === "www.pulsepay.com.ng" ||
  hostname.endsWith(".railway.app") ||
  hostname.endsWith(".up.railway.app");

/**
 * Empty string means "same origin, use relative URLs".
 *
 * Anything served from an origin this file does not recognise — the admin console,
 * a Vercel preview — falls back to the production API rather than issuing relative
 * requests to a static host that has no API to answer them.
 */
export const API_BASE = envBase || (isSameOriginBackend ? "" : "https://pulsepay.com.ng");
