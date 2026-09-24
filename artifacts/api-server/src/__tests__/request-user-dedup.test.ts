import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const ROUTES = fs.readFileSync(
  path.join(path.resolve(__dirname, ".."), "routes", "routes.ts"),
  "utf8",
);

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
    expect(loader).toContain("req.__requestUser !== undefined");
    expect(loader).toContain("req.__requestUser = null");
  });

  it("caches on the request, never in a module-level map", () => {
    expect(loader).toContain("req.__requestUser");
    expect(loader).not.toMatch(/new Map\(/);
    expect(loader).not.toMatch(/\bglobal(This)?\./);
  });

  it("still queries on the OIDC path, where localUser is deliberately null", () => {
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
    expect(middleware("checkSuspension")).toContain("user?.isSuspended");
    expect(middleware("checkPermission")).toContain("if (user && !user[permissionField])");
  });

  it("no gate re-selects the user row directly any more", () => {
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
