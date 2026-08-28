/**
 * One account's data must never appear under another account's session.
 *
 * ## The report
 *
 * "log out from my other account and login to a new my old account flash before my
 * new one show this is security concern." They are right that it is a security
 * concern: for a moment after signing in, the previous customer's balance and
 * transactions were on screen under the new customer's session.
 *
 * ## Where it actually was
 *
 * Not mobile. Mobile already calls `clearQueryCacheForAuthChange()` at all three
 * auth boundaries, keeps no persister, and sets no `placeholderData` anywhere.
 *
 * It was WEB — and the owner reaches the site from a phone browser, which is why
 * they described it as "the app". Three things combined:
 *
 *   1. `queryClient.ts` sets `placeholderData: (previousData) => previousData` as a
 *      GLOBAL default, so every query renders the last value it saw while refetching.
 *   2. `staleTime: 5min` / `gcTime: 30min` keep that value alive well past a logout.
 *   3. Sign-in never cleared the cache.
 *
 * So the new session mounted its components, each query found the previous
 * customer's data as its placeholder, and displayed it until the refetch landed.
 *
 * ## Why the fix is a document reload and not `queryClient.clear()`
 *
 * Because there are TWO mechanisms and `clear()` only reaches one. Both are
 * measured against the real library in `query-cache-leak.test.ts`, which is where
 * this reasoning is actually established — the assertions in THIS file are all
 * source-level and prove only that the code says what it says.
 *
 *   1. Within `staleTime`, a component mounting in the new session reads the old
 *      session's cache entry as `status: "success"`, `isStale: false`, and issues no
 *      refetch. `clear()` fixes this one.
 *   2. A component that stays MOUNTED keeps reporting its last result after
 *      `clear()` — and after `resetQueries()` — with `isPlaceholderData: false`,
 *      i.e. as current data for an account just logged out. `placeholderData` then
 *      extends it across the next fetch. `clear()` does NOT fix this one.
 *
 * Removing the global default would shrink (2) and would also make every metric
 * card blink to zero on every routine refetch, trading a security bug for a visible
 * regression on every screen. A reload closes both, because it discards the heap.
 *
 * A full `window.location.replace("/")` discards the entire JavaScript heap:
 * observers, cache, and any module-level state. It is the only option here that is
 * total, and sign-in is exactly the moment where one extra page load is acceptable.
 *
 * Source-level, matching this directory's convention.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..");
const LOGIN = readFileSync(join(SRC, "pages", "Login.tsx"), "utf8");
const USE_AUTH = readFileSync(join(SRC, "hooks", "use-auth.ts"), "utf8");
const LAYOUT = readFileSync(join(SRC, "components", "Layout.tsx"), "utf8");
const QUERY_CLIENT = readFileSync(join(SRC, "lib", "queryClient.ts"), "utf8");

describe("signing in cannot inherit the previous session's data", () => {
  it("replaces the document rather than client-side navigating", () => {
    // A client-side navigation keeps the heap, and therefore keeps the observers
    // holding the previous customer's placeholder data.
    expect(LOGIN).toMatch(/window\.location\.replace\(/);
  });

  it("uses replace, not assign, so Back cannot return to the login page", () => {
    expect(LOGIN).not.toMatch(/window\.location\.assign\(/);
    expect(LOGIN).toMatch(/window\.location\.replace\("\/"\)/);
  });

  it("does it on BOTH sign-in paths, not just the password one", () => {
    /*
     * There are two ways into a session: the ordinary password login and the
     * dormant-account reactivation flow. Fixing one and not the other leaves a
     * reachable route with the original bug — and the reactivation path is the
     * likelier one to hit it, since it is used by somebody returning to an old
     * account, which is precisely what was reported.
     */
    const occurrences = LOGIN.match(/window\.location\.replace\(/g) ?? [];
    expect(occurrences.length).toBeGreaterThanOrEqual(2);
  });
});

describe("the reactivation notice survives the reload", () => {
  it("hands the toast over through sessionStorage", () => {
    /*
     * The reload discards the React tree, so a toast queued before it would never
     * render. This message is not decorative: it carries the regulatory ₦20,000
     * per-24h limit that applies to a just-reactivated account. Dropping it would
     * mean the customer learns about the cap by being refused.
     */
    expect(LOGIN).toContain("pulsepay_pending_toast");
    expect(LOGIN).toMatch(/sessionStorage\.setItem\(/);
  });

  it("is read once on the other side and then removed", () => {
    expect(LAYOUT).toContain("pulsepay_pending_toast");
    expect(LAYOUT).toMatch(/sessionStorage\.removeItem\(/);
  });

  it("uses sessionStorage rather than localStorage", () => {
    // A pending toast is scoped to this tab and this session. In localStorage it
    // would outlive the session and pop up again in an unrelated tab later.
    const at = LOGIN.indexOf("pulsepay_pending_toast");
    const window_ = LOGIN.slice(Math.max(0, at - 400), at + 400);
    expect(window_).toContain("sessionStorage");
    expect(window_).not.toContain("localStorage.setItem");
  });
});

describe("logging out clears the cache even when the server call fails", () => {
  it("clears on the error path too", () => {
    /*
     * The old code cleared on success only. A logout whose network request failed
     * — offline, 500, timeout — navigated away with the whole cache intact, which
     * is the same leak arrived at from the other direction and is MORE likely on a
     * flaky mobile connection.
     */
    expect(USE_AUTH).toMatch(/onError/);
    expect(USE_AUTH).toMatch(/queryClient\.clear\(\)/);
  });

  it("also nulls the user query, so nothing renders as still-signed-in", () => {
    expect(USE_AUTH).toMatch(/setQueryData\([^)]*null\)/);
  });
});

describe("the global placeholderData default is understood, not accidentally removed", () => {
  it("is still in place, because it is load-bearing for refetch flicker", () => {
    /*
     * This is deliberately asserted as PRESENT. Deleting it looks like a tidy fix
     * for the flash and is not one: it makes every metric card blink to zero on
     * every routine background refetch, on every screen. The reload above is what
     * addresses the security issue; this default addresses a different problem and
     * should stay.
     */
    expect(QUERY_CLIENT).toMatch(
      /placeholderData:\s*\(previousData[^)]*\)\s*=>\s*previousData/,
    );
  });

  it("is documented at the site of the code, with both mechanisms named", () => {
    // Whoever next tries to "simplify" the login redirect needs to find the reason
    // here, not in a commit message — including the part that says clearing the
    // cache is a PARTIAL fix, which is the detail that makes the reload look
    // unnecessary if you only know about mechanism 1.
    expect(LOGIN).toMatch(/placeholderData/);
    expect(LOGIN).toMatch(/staleTime/);
    expect(LOGIN).toMatch(/query-cache-leak/);
  });
});
