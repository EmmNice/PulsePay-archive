import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const ROUTES = fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8");
const PSB_WAAS = fs.readFileSync(path.join(SRC, "psb-waas.ts"), "utf8");

describe("open_wallet does not accept an account name", () => {
  it("OpenWalletParams has no accountName field — 9PSB derive it", () => {
    const at = PSB_WAAS.indexOf("export interface OpenWalletParams {");
    expect(at).toBeGreaterThan(-1);
    const decl = PSB_WAAS.slice(at, PSB_WAAS.indexOf("\n}", at));
    expect(decl).not.toMatch(/\baccountName\b/);
    expect(decl).toContain("lastName");
    expect(decl).toContain("otherNames");
  });
});

describe("provisioning stores the provider's name", () => {
  const persistCall = (() => {
    const at = ROUTES.indexOf("createdAccount = await storage.createVirtualAccount({");
    expect(at, "the provisioning persist call was not found").toBeGreaterThan(-1);
    return ROUTES.slice(at, at + 3000);
  })();

  it("prefers the provider's returned name over our constructed one", () => {
    expect(persistCall).toContain("accountName: created.accountName ?? acctName");
  });

  it("does not store our own constructed string unconditionally", () => {
    const live = persistCall
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(live).not.toMatch(/accountName:\s*acctName\s*,/);
  });

  it("still falls back to our own name when the provider returns none", () => {
    expect(persistCall).toContain("?? acctName");
  });

  it("reads the provider's name from both the open and the adopt paths", () => {
    expect(ROUTES).toContain("accountName: (opened as any).accountName ?? acctName");
    expect(ROUTES).toContain("accountName: w.fullName ?? w.accountName ?? acctName");
  });
});
