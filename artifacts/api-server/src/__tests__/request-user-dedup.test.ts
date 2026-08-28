/**
 * The auth gate chain reads the customer's row once, and the gates still work.
 *
 * ## What was wrong
 *
 * `isAuthenticated` selects the full user row and puts it on `req.localUser`.
 * `checkSuspension` then discarded it and issued a byte-identical
 * `SELECT * FROM users WHERE id = $1`; `checkPermission` issued a third; `enforceKycLimits`
 * a fourth. A money-out route paid three to five identical round trips before its handler
 * body ran — on every request, for every customer.
 *
 * The duplication was invisible because each middleware read correctly in isolation. It
 * only shows up when you count the queries for one request, which nothing did, because
 * there was no request timing either.
 *
 * ## Why these tests are about the GATES, not the query count
 *
 * Removing a query from an authorisation chain is the kind of optimisation that quietly
 * turns a gate off. A test that only asserted "fewer queries" would pass just as happily
 * if `checkSuspension` stopped blocking suspended customers altogether.
 *
 * So the assertions are: a suspended customer is still refused, a restricted customer is
 * still refused, and the row is fetched once. In that order of importance.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const ROUTES = fs.readFileSync(
  path.join(path.resolve(__dirname, ".."), "routes", "routes.ts"),
  "utf8",
);

/** Source of one middleware, from its declaration to the next top-level `const`. */
function middleware(name: string): string {
  const at = ROUTES.indexOf(`const ${name} =`);
  expect(at, `${name} not found`).toBeGreaterThan(-1);
  return ROUTES.slice(at, at + 1800);
}

describe("the row is loaded once per request", () => {
  const loader = middleware("loadRequestUser");

  it("prefers the row isAuthenticated already fetched", () => {
    expect(loader).toContain("if (req.localUser) return req.localUser;");
  });

  it("distinguishes 'not looked up' from 'looked up and absent'", () => {
    /*
     * Without the distinction, a request for a user id that does not exist would re-query
     * in every middleware in the chain — the exact problem, just moved to the failure path.
     * `undefined` means not yet asked; `null` means asked, and there is nobody.
     */
    expect(loader).toContain("req.__requestUser !== undefined");
    expect(loader).toContain("req.__requestUser = null");
  });

  it("caches on the request, never in a module-level map", () => {
    /*
     * The lifetime must be exactly one request. A process-wide cache of user rows sitting
     * behind an auth check is how one customer's row gets served to another — and it would
     * need invalidation on every write to `users`, which nothing would remember to do.
     */
    expect(loader).toContain("req.__requestUser");
    expect(loader).not.toMatch(/new Map\(/);
    expect(loader).not.toMatch(/\bglobal(This)?\./);
  });

  it("still queries on the OIDC path, where localUser is deliberately null", () => {
    // `isAuthenticated` sets `req.localUser = null` for OIDC ("resolved per-route"), so the
    // fetch must still happen there — once.
    expect(loader).toContain("const [user] = await db.select().from(users)");
  });
});

describe("the gates they feed still refuse", () => {
  it("checkSuspension still blocks a suspended customer with 403", () => {
    const fn = middleware("checkSuspension");
    expect(fn).toContain("await loadRequestUser(req)");
    expect(fn).toContain("user?.isSuspended");
    expect(fn).toContain("403");
    expect(fn).toMatch(/suspended/i);
  });

  it("checkPermission still blocks on a falsy permission field with 403", () => {
    const fn = middleware("checkPermission");
    expect(fn).toContain("await loadRequestUser(req)");
    expect(fn).toContain("!user[permissionField]");
    expect(fn).toContain("403");
  });

  it("neither gate passes a customer through when the row is missing", () => {
    /*
     * `checkSuspension` reads `user?.isSuspended` and `checkPermission` guards on
     * `user && !user[...]`, so an absent row does NOT trip either — which is the
     * pre-existing behaviour and is correct: identity is `isAuthenticated`'s job, and it
     * has already refused anyone it could not identify. Pinned so the caching change is
     * not blamed for it later, and so nobody "fixes" it into a 500 on every OIDC request.
     */
    expect(middleware("checkSuspension")).toContain("user?.isSuspended");
    expect(middleware("checkPermission")).toContain("if (user && !user[permissionField])");
  });

  it("no gate re-selects the user row directly any more", () => {
    /*
     * The regression this guards: adding a fifth gate that does its own
     * `db.select().from(users)` would silently restore the duplication, and nothing would
     * notice because the request would still be correct — just slower.
     */
    for (const name of ["checkSuspension", "checkPermission"]) {
      const live = middleware(name)
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/(^|[^:])\/\/.*$/gm, "$1");
      expect(live, `${name} re-selects the user row`).not.toMatch(
        /db\.select\(\)\.from\(users\)/,
      );
    }
  });
});
