/**
 * Finding the session cookie in a `Set-Cookie` header.
 *
 * ## Why this is its own file
 *
 * This was one regex inside `api.ts`, and it looked for `connect.sid` — the
 * express-session default. The server stopped issuing that name: the customer
 * session is `pulse_user_session` now (see `USER_SESSION_COOKIE` in the API's
 * oidcAuth.ts), renamed so that admin capability could be split onto a separate,
 * path-scoped cookie.
 *
 * So the regex stopped matching, and the consequences were quiet and severe:
 *
 *   - nothing was ever written to secure storage, so `apiFetch` never sent a
 *     `Cookie` header, and the app depended entirely on the platform cookie jar
 *     (`NSHTTPCookieStorage` / Android `CookieManager`). That jar is not a
 *     guaranteed store — it does not reliably survive process death, an app
 *     update, or a `SameSite=None` cross-origin response — which is why customers
 *     were being asked to sign in again at apparently random times;
 *   - and `clearSession()` on sign-out removed a key that had never been written,
 *     so signing out did not necessarily end the session either.
 *
 * A name is exactly the kind of detail a passing typecheck cannot catch, so the
 * extraction is pure and tested here rather than buried in the fetch wrapper.
 */

/**
 * Session cookie names, most current first.
 *
 * Both are accepted deliberately. `legacySessionCookieShim` on the server still
 * honours an inbound `connect.sid` so that sessions issued before the rename keep
 * working, and a client that only understood the new name would fail against an
 * older deployment — which is precisely the version-skew trap that caused this bug.
 */
export const SESSION_COOKIE_NAMES = ['pulse_user_session', 'connect.sid'] as const;

function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Pull the session cookie out of a `Set-Cookie` header, as `name=value`.
 *
 * Returns the whole `name=value` pair rather than just the value, because that is
 * what goes back out in the `Cookie` request header and the name must match the one
 * the server issued.
 *
 * React Native joins repeated `Set-Cookie` headers into one comma-separated string,
 * so the whole header is scanned rather than assumed to hold a single cookie. When
 * several session cookies are present the newest name wins, which matters during a
 * deploy that re-issues an old session under the new name.
 */
export function extractSessionCookie(setCookieHeader: string | null | undefined): string | null {
  const header = String(setCookieHeader ?? '');
  if (!header) return null;

  for (const name of SESSION_COOKIE_NAMES) {
    // `[^;,\s]+` stops at the attribute separator, the cookie separator, or
    // whitespace, so `Path`, `Expires` and `HttpOnly` are never swallowed.
    const match = header.match(new RegExp(`(?:^|[;,\\s])${escapeForRegExp(name)}=([^;,\\s]+)`));
    if (match?.[1]) return `${name}=${match[1]}`;
  }
  return null;
}

/**
 * Whether a stored cookie is one we would still send.
 *
 * Guards against a value persisted by an older build under a name the server no
 * longer accepts: sending it would authenticate nobody while looking like a live
 * session, which shows up as an app that is signed in until the first request.
 */
export function isKnownSessionCookie(stored: string | null | undefined): boolean {
  if (!stored) return false;
  return SESSION_COOKIE_NAMES.some((name) => stored.startsWith(`${name}=`));
}
