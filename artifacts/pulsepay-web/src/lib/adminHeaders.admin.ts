import { API_BASE } from "./apiBase";

/**
 * The admin bearer token, attached to admin API requests only.
 *
 * ## Why this is a separate module
 *
 * This logic used to live inside `queryClient.ts`, which both applications import.
 * That meant the customer bundle shipped the admin token plumbing — the
 * `sessionStorage` read, the header name, and the `/api/admin/` path test — to every
 * customer, as unreachable code they nonetheless downloaded. Unreachable is not the
 * same as absent, and "there is no admin code in the customer bundle" should be a
 * fact about the artifact, not a claim about control flow.
 *
 * `@admin-headers` is aliased at build time (see vite.config.ts): the admin build
 * resolves it here, the customer build resolves it to a stub that returns nothing.
 * Rollup then eliminates this file from the customer graph entirely.
 *
 * ## Why a bearer token exists at all
 *
 * The console is served from its own origin and calls the API on another, so Safari
 * and iOS block the `pulse_admin_session` cookie as third-party. The token is an
 * HMAC the server signed at `/api/admin/otp/verify`, carried in `X-Admin-Token`.
 *
 * It is deliberately NOT sent to every request. It was, once — every helper in the
 * API layer attached it — so an 8-hour admin credential was published to
 * `/api/auth/user`, `/api/transfers/internal` and roughly three hundred other
 * consumer endpoints, any of which might log, proxy or forward its headers. Scoping
 * it to `/api/admin/` costs nothing, because those are the only routes that accept
 * it.
 *
 * `sessionStorage`, not `localStorage`: the earlier fallback kept the token across
 * browser restarts, long after the console had been closed.
 */
function adminBearerHeaders(): Record<string, string> {
  // Same-origin means the cookie works and no bearer is needed.
  if (!API_BASE) return {};
  if (typeof window === "undefined") return {};

  const headers: Record<string, string> = {};
  // The staff bearer, minted by the staff auth API on sign-in. The admin console now authenticates
  // as a STAFF identity, so both the console data routes and the staff routes accept it as the
  // X-Staff-Token header. There is no customer/admin token any more.
  const token = sessionStorage.getItem("staffToken") || "";
  if (token) headers["X-Staff-Token"] = token;
  return headers;
}

/** Whether this URL is a console API path, and so may carry the staff bearer token. */
function isAdminApiUrl(url: string): boolean {
  // Accept a relative path or an absolute URL against the configured API base.
  const path = url.startsWith("http") ? url.replace(/^https?:\/\/[^/]+/, "") : url;
  return (
    path.startsWith("/api/admin/") ||
    path === "/api/admin" ||
    path.startsWith("/api/staff/") ||
    path === "/api/staff"
  );
}

/** Headers for `url`: the admin bearer for admin paths, nothing otherwise. */
export function adminHeadersFor(url: string): Record<string, string> {
  return isAdminApiUrl(url) ? adminBearerHeaders() : {};
}
