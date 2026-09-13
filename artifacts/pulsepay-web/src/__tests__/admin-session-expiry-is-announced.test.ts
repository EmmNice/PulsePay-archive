/**
 * An admin session that ends mid-session must say so once, not fail every panel separately.
 *
 * ## What this cost
 *
 * `AdminProtectedRoute` asks `/api/admin/session` exactly once, on mount. Nothing re-checks. So a
 * session that lapsed while the console was open left it fully rendered and entirely
 * non-functional: each panel failed independently, with whatever wording that panel happened to
 * have, and nothing anywhere said the session had ended.
 *
 * An operator spent most of an hour on the security event log because of this. He tried every
 * filter combination — Open, Acknowledged, All, all severities, no type filter — against a server
 * that was replying to every request with:
 *
 *     {"code":"ADMIN_2FA_REQUIRED","message":"Sign in through the admin console to continue."}
 *
 * The server was clear the whole time. The console never passed the message on, because no single
 * panel is the right place to act on "your session is over" and so no panel did.
 *
 * ## The shape, again
 *
 * This is the fifth instance in one session of the same failure: a control or signal that could not
 * do its job, presenting as something else. Two audit checks reading files absent in production, an
 * event log rendering a failed query as an empty one, a writability check that never wrote, an
 * unbounded count that broke the page it counted — and now an auth guard that only guards the first
 * render.
 *
 * The through-line is that **each one degraded into a message the reader would misinterpret**
 * rather than an obvious failure. That is what makes them expensive.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const queryClient = readFileSync(join(SRC, "lib", "queryClient.ts"), "utf8");
const adminApp = readFileSync(join(SRC, "AdminApp.tsx"), "utf8");

describe("the expiry is detected centrally", () => {
  it("broadcasts on ADMIN_2FA_REQUIRED, where every admin request already passes", () => {
    /*
     * In `throwIfResNotOk`, so it fires for any admin call from any panel. Detecting it per panel
     * is what produced a dozen different failures for one cause.
     */
    expect(queryClient).toMatch(/json\.code === "ADMIN_2FA_REQUIRED"/);
    expect(queryClient).toMatch(/new CustomEvent\("adminSessionExpired"/);
  });

  it("follows the pattern ACCOUNT_LOCKED already established", () => {
    // A second mechanism for "a global auth condition arrived in a response" would be one too many.
    const block = queryClient.slice(queryClient.indexOf("async function throwIfResNotOk"));
    expect(block.slice(0, 2600)).toMatch(/accountLocked/);
    expect(block.slice(0, 2600)).toMatch(/adminSessionExpired/);
  });

  it("fires before the error is thrown to the caller", () => {
    /*
     * The throw is what each panel renders. If the broadcast came after it, the redirect would
     * depend on whether some caller happened to swallow the error first.
     */
    const block = queryClient.slice(queryClient.indexOf("async function throwIfResNotOk"));
    const dispatchAt = block.indexOf('adminSessionExpired');
    const throwAt = block.indexOf("throw new ApiError");
    expect(dispatchAt).toBeGreaterThan(-1);
    expect(throwAt).toBeGreaterThan(dispatchAt);
  });
});

describe("the admin console acts on it", () => {
  it("listens for the broadcast", () => {
    expect(adminApp).toMatch(/addEventListener\("adminSessionExpired"/);
  });

  it("removes the listener on unmount", () => {
    // Otherwise every remount of a protected route adds another redirect handler.
    expect(adminApp).toMatch(/removeEventListener\("adminSessionExpired"/);
  });

  it("ends the session through the SAME path as a denied check", () => {
    /*
     * One function, two callers. Duplicating it is how one path forgets to drop the bearer token —
     * which would leave a usable admin credential in storage after access was refused.
     */
    expect(adminApp).toMatch(/function endAdminSession\(\): void/);
    const denied = adminApp.slice(adminApp.indexOf('if (adminState !== "denied") return;'));
    expect(denied.slice(0, 200)).toMatch(/endAdminSession\(\)/);
    const listener = adminApp.slice(adminApp.indexOf('addEventListener("adminSessionExpired"') - 300);
    expect(listener.slice(0, 400)).toMatch(/endAdminSession\(\)/);
  });

  it("clears every credential, including the bearer token", () => {
    const fn = adminApp.slice(
      adminApp.indexOf("function endAdminSession(): void"),
      adminApp.indexOf("function AdminProtectedRoute"),
    );
    for (const key of ["staffAccountId", "staffToken", "staffChallenge"]) {
      expect(fn, `${key} is not cleared`).toMatch(new RegExp(key));
    }
    expect(fn).toMatch(/window\.location\.replace\("\/admin-login"\)/);
  });

  it("survives storage being unavailable", () => {
    /*
     * A private-mode browser can throw on `sessionStorage`. Failing there must not prevent the
     * redirect — being stuck on a dead console is worse than a stale token.
     */
    const fn = adminApp.slice(
      adminApp.indexOf("function endAdminSession(): void"),
      adminApp.indexOf("function AdminProtectedRoute"),
    );
    const catchAt = fn.indexOf("} catch {");
    const redirectAt = fn.indexOf("window.location.replace");
    expect(catchAt).toBeGreaterThan(-1);
    expect(redirectAt, "the redirect must sit outside the try/catch").toBeGreaterThan(catchAt);
  });
});
