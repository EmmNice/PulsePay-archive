/**
 * Signing out of the admin console must land on a page that exists.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What happened
 *
 * `logoutMutation` redirected to a hardcoded `/login`. The admin console is a SEPARATE ORIGIN with
 * its own router — `/`, `/admin-login`, `/admin/accept-invite`, `/admin`, and Not Found for
 * everything else. `AdminApp.tsx` says so in its own words: "There is no customer app on this origin
 * to fall through to."
 *
 * So an administrator who signed out got the 404 page. And the 404 page offers "Go to Dashboard" and
 * "Back to Home" — neither of which is the admin sign-in — so the only way back in was a URL you had
 * to already know. Somebody signing out at the end of a shift would reasonably conclude the console
 * was broken.
 *
 * These are source assertions because the property is a relationship between two files: the redirect
 * target in the auth hook and the route table in the admin router. Nothing at runtime in one of them
 * can see the other, which is exactly how they came to disagree.
 */
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const SRC = path.join(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const AUTH = read("hooks/use-auth.ts");
const ADMIN_APP = read("AdminApp.tsx");

/** The paths the admin router actually knows, read out of its own route table. */
const adminRoutes = [...ADMIN_APP.matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => m[1]);

describe("the admin router's own route table", () => {
  it("has an admin sign-in route", () => {
    expect(adminRoutes).toContain("/admin-login");
  });

  it("does NOT have the customer sign-in route", () => {
    /*
     * The premise of the bug. If this ever becomes false the hardcoded `/login` would have worked,
     * and this whole test group becomes unnecessary rather than wrong — so it is asserted explicitly
     * instead of assumed.
     */
    expect(adminRoutes).not.toContain("/login");
  });
});

describe("the redirect target", () => {
  it("is no longer a hardcoded /login", () => {
    expect(AUTH).not.toMatch(/window\.location\.replace\("\/login"\)/);
  });

  it("is chosen from the current path", () => {
    /*
     * Decided at runtime from `location.pathname` rather than from a build flag, so it is correct in
     * both bundles without either needing to be configured — and cannot drift if the alias setup in
     * vite.config.ts changes.
     */
    expect(AUTH).toMatch(/function signInPathForThisApp/);
    expect(AUTH).toMatch(/pathname\.startsWith\("\/admin"\)/);
    expect(AUTH).toMatch(/window\.location\.replace\(signInPathForThisApp\(\)\)/);
  });

  it("sends the admin app to a route the admin router serves", () => {
    // The actual invariant: whatever the helper can return for /admin must be in the route table.
    const helper = AUTH.slice(AUTH.indexOf("function signInPathForThisApp"));
    const adminTarget = helper.match(/\?\s*"([^"]+)"/)?.[1];
    expect(adminTarget, "no admin branch found in the helper").toBeTruthy();
    expect(adminRoutes).toContain(adminTarget);
  });

  it("still sends the customer app to the customer sign-in", () => {
    // Fixing the admin case must not sign customers out onto an admin page.
    const helper = AUTH.slice(AUTH.indexOf("function signInPathForThisApp"));
    expect(helper).toMatch(/:\s*"\/login"/);
  });
});
