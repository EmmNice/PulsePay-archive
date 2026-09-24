import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const SRC = path.join(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const AUTH = read("hooks/use-auth.ts");
const ADMIN_APP = read("AdminApp.tsx");

const adminRoutes = [...ADMIN_APP.matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => m[1]);

describe("the admin router's own route table", () => {
  it("has an admin sign-in route", () => {
    expect(adminRoutes).toContain("/admin-login");
  });

  it("does NOT have the customer sign-in route", () => {
    expect(adminRoutes).not.toContain("/login");
  });
});

describe("the redirect target", () => {
  it("is no longer a hardcoded /login", () => {
    expect(AUTH).not.toMatch(/window\.location\.replace\("\/login"\)/);
  });

  it("is chosen from the current path", () => {
    expect(AUTH).toMatch(/function signInPathForThisApp/);
    expect(AUTH).toMatch(/pathname\.startsWith\("\/admin"\)/);
    expect(AUTH).toMatch(/window\.location\.replace\(signInPathForThisApp\(\)\)/);
  });

  it("sends the admin app to a route the admin router serves", () => {
    const helper = AUTH.slice(AUTH.indexOf("function signInPathForThisApp"));
    const adminTarget = helper.match(/\?\s*"([^"]+)"/)?.[1];
    expect(adminTarget, "no admin branch found in the helper").toBeTruthy();
    expect(adminRoutes).toContain(adminTarget);
  });

  it("still sends the customer app to the customer sign-in", () => {
    const helper = AUTH.slice(AUTH.indexOf("function signInPathForThisApp"));
    expect(helper).toMatch(/:\s*"\/login"/);
  });
});
