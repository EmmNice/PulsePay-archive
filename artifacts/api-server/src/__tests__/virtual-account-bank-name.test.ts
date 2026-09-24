import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const ROUTES = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

async function loadPresentableBankName() {
  const mod = await import("../statements.js");
  return mod.presentableBankName;
}

function virtualAccountHandler(): string {
  const at = ROUTES.indexOf('app.get("/api/virtual-account"');
  expect(at).toBeGreaterThan(-1);
  const end = ROUTES.indexOf('app.post("/api/virtual-account/create"', at);
  expect(end).toBeGreaterThan(at);
  return ROUTES.slice(at, end);
}

describe("environment markers never reach a customer", () => {
  it.each([
    ["Wema Bank (Dev)", "Wema Bank"],
    ["Wema Bank [STAGING]", "Wema Bank"],
    ["9PSB (sandbox)", "9PSB"],
    ["Providus Bank - test", "Providus Bank"],
  ])("strips %s to %s", async (raw, expected) => {
    const presentableBankName = await loadPresentableBankName();
    expect(presentableBankName(raw)).toBe(expected);
  });

  it.each([
    ["9PSB"],
    ["Wema Bank"],
    ["Development Bank of Nigeria"],
  ])("leaves a real name alone: %s", async (name) => {
    const presentableBankName = await loadPresentableBankName();
    expect(presentableBankName(name)).toBe(name);
  });
});

describe("GET /api/virtual-account decides the bank name", () => {
  it("normalises the bankName column before responding", () => {
    expect(virtualAccountHandler()).toContain("bankName: presentableBankName(va.bankName ?? null)");
  });

  it("normalises every entry in allAccounts too, not just the column", () => {
    const handler = virtualAccountHandler();
    expect(handler).toContain("allAccounts");
    expect(handler).toMatch(/parsed\.map\([\s\S]{0,120}presentableBankName/);
  });

  it("does not respond with the raw row", () => {
    const handler = virtualAccountHandler();
    expect(handler).not.toMatch(/res\.json\(va\)\s*;/);
    expect(handler).toContain("...va,");
  });

  it("survives an unparseable allAccounts rather than 500ing", () => {
    expect(virtualAccountHandler()).toMatch(/catch\s*\{/);
  });
});

describe("no client re-decides which bank to show", () => {
  it("web's FundWallet no longer prefers a Wema account", () => {
    const web = stripComments(
      readFileSync(
        join(import.meta.dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "FundWallet.tsx"),
        "utf8",
      ),
    );
    expect(web).not.toMatch(/accounts\.filter\([^)]*wema/i);
    expect(web).not.toMatch(/bankCode === "035"/);
    expect(web).toContain("const displayAccounts = accounts;");
  });

  it("neither client hardcodes an issuing bank name", () => {
    for (const rel of [
      ["..", "..", "..", "pulsepay-web", "src", "pages", "FundWallet.tsx"],
      ["..", "..", "..", "pulsepay-web", "src", "features", "onboarding", "AccountState.tsx"],
      ["..", "..", "..", "pulsepay-mobile", "components", "BalanceCard.tsx"],
      ["..", "..", "..", "pulsepay-mobile", "app", "add-money.tsx"],
    ]) {
      const withoutComments = stripComments(readFileSync(join(import.meta.dirname, ...rel), "utf8"));
      expect(withoutComments).not.toMatch(/["'>]\s*Wema/i);
    }
  });
});
