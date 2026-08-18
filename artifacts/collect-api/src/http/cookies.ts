/**
 * Session cookie construction.
 *
 * A cookie carrying a session token is a bearer credential the browser attaches
 * automatically, so its attributes are a security control rather than formatting.
 *
 *   HttpOnly   — script cannot read it, so an XSS that would otherwise exfiltrate the
 *                session cannot. Always set.
 *   Secure     — sent only over TLS, so it is never in the clear. Set except in
 *                development, where there is no TLS and forcing it would make login
 *                silently fail locally.
 *   SameSite   — Lax by default (correct for a same-registrable-domain deployment);
 *                None for a cross-domain one, which forces Secure and leans on the
 *                Origin CSRF check in the transport stage.
 *   Path=/     — the cookie applies to the whole API.
 *   Max-Age    — bounds the cookie's lifetime in the browser to the session's absolute
 *                ceiling, so a closed laptop does not leave a usable cookie for longer
 *                than the session it names would live server-side anyway.
 */
import { SESSION_COOKIE_NAME } from "../auth/sessions.js";
import { STAFF_SESSION_COOKIE_NAME } from "../admin/staffSessions.js";

export interface CookieAttributes {
  readonly secure: boolean;
  readonly sameSite: "lax" | "none";
}

export function buildSessionCookie(
  token: string,
  maxAgeSeconds: number,
  attributes: CookieAttributes,
): string {
  return serialise(SESSION_COOKIE_NAME, token, {
    ...attributes,
    maxAgeSeconds,
  });
}

/**
 * A cookie that clears the session.
 *
 * Same attributes as the one that set it — a browser matches a deletion cookie to the
 * one it replaces by name, path and the security attributes, so an expiry with
 * mismatched attributes can leave the original in place. `Max-Age=0` is the deletion.
 */
export function clearSessionCookie(attributes: CookieAttributes): string {
  return serialise(SESSION_COOKIE_NAME, "", { ...attributes, maxAgeSeconds: 0 });
}

/**
 * The staff console's cookie.
 *
 * A DIFFERENT NAME from the merchant dashboard's, and that matters beyond tidiness.
 * If both surfaces used one name and were ever served under a shared parent domain,
 * whichever cookie the browser sent would decide which product the caller was
 * authenticated to — and the authenticate stage refuses a request presenting two
 * credentials, so the failure would be an unexplainable intermittent 401 rather than
 * a privilege confusion. Distinct names make the two sessions independent.
 *
 * It is also distinct from the consumer platform's `pulse_admin_session`: that is a
 * different product's staff console and the two must never be interchangeable.
 */
export function buildStaffSessionCookie(
  token: string,
  maxAgeSeconds: number,
  attributes: CookieAttributes,
): string {
  return serialise(STAFF_SESSION_COOKIE_NAME, token, { ...attributes, maxAgeSeconds });
}

export function clearStaffSessionCookie(attributes: CookieAttributes): string {
  return serialise(STAFF_SESSION_COOKIE_NAME, "", { ...attributes, maxAgeSeconds: 0 });
}

function serialise(
  name: string,
  value: string,
  options: CookieAttributes & { readonly maxAgeSeconds: number },
): string {
  const parts = [`${name}=${value}`, "Path=/", "HttpOnly", `Max-Age=${options.maxAgeSeconds}`];
  // None cannot be sent without Secure — browsers reject the pair — so Secure is forced
  // whenever SameSite is None regardless of the environment flag.
  if (options.secure || options.sameSite === "none") parts.push("Secure");
  parts.push(`SameSite=${options.sameSite === "none" ? "None" : "Lax"}`);
  return parts.join("; ");
}
