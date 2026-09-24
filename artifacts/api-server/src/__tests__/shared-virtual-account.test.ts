import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = (p: string[]) => readFileSync(join(import.meta.dirname, "..", ...p), "utf8");
const STORAGE = SRC(["storage.ts"]);
const WEBHOOK = SRC(["webhooks", "handleInboundWebhook.ts"]);
const ROUTES = SRC(["routes", "routes.ts"]);
const ONBOARDING = SRC(["onboarding.ts"]);

function fn(src: string, signature: string): string {
  const at = src.indexOf(signature);
  expect(at, `${signature} not found`).toBeGreaterThan(-1);
  return src.slice(at, at + 2600);
}

describe("attribution refuses to guess an owner", () => {
  it("resolveAccountOwner exists and delegates to the strict one", () => {
    expect(STORAGE).toContain("async resolveAccountOwner(accountNumber: string)");
    expect(fn(STORAGE, "async resolveAccountOwner(")).toContain("this.describeAccountOwner(accountNumber)");
  });

  it("it considers only active rows", () => {
    const body = fn(STORAGE, "async describeAccountOwner(");
    expect(body).toContain("eq(virtualAccounts.isActive, true)");
  });

  it("it refuses when more than one row matches, rather than picking one", () => {
    const body = fn(STORAGE, "async describeAccountOwner(");
    expect(body).toMatch(/rows\.length > 1/);
    expect(body).toMatch(/userId: null, matchedRows: rows\.length, ambiguous: true/);
  });

  it("it stops looking after two, because two is enough to know the answer is unsafe", () => {
    expect(fn(STORAGE, "async describeAccountOwner(")).toContain(".limit(2)");
  });
});

describe("the internal-account guard still fails CLOSED", () => {
  it("getVirtualAccountByNumber does not filter on is_active", () => {
    const body = fn(STORAGE, "async getVirtualAccountByNumber(");
    const whereClause = body.slice(body.indexOf(".where("), body.indexOf(".where(") + 200);
    expect(whereClause).not.toContain("isActive");
  });

  it("and it still answers when several rows match", () => {
    const body = fn(STORAGE, "async getVirtualAccountByNumber(");
    expect(body).toContain("return { ...va, user:");
  });
});

describe("inbound credits are attributed through the strict resolver", () => {
  it("the webhook uses the strict resolver, not a raw first-row read", () => {
    expect(WEBHOOK).toContain("storage.describeAccountOwner(evt.accountNumber)");
  });

  it("the webhook no longer takes the first matching row itself, anywhere in the file", () => {
    const live = WEBHOOK.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(live).not.toMatch(/const \[va\][\s\S]{0,200}virtualAccounts\.accountNumber/);
  });

  it("the by-account lookup route also goes through it", () => {
    expect(ROUTES).toContain("storage.resolveAccountOwner(String(accountNumber))");
  });
});

describe("a retired provider's account is not presented as a funding account", () => {
  it("there is one shared test for what 'current provider' means", () => {
    expect(ONBOARDING).toContain("export function isCurrentProviderAccount(");
  });

  it("GET /api/virtual-account uses it", () => {
    expect(ROUTES).toContain("isCurrentProviderAccount(stored)");
  });

  it("provisioned is judged on the account, not just the legacy reference column", () => {
    expect(ONBOARDING).toContain("isCurrentProviderAccount(virtualAccount)");
    expect(ONBOARDING).toMatch(/virtualAccount !== undefined/);
  });

  it("the status route looks the account up and passes it in", () => {
    expect(ONBOARDING).toContain("buildOnboardingStatus(user, account ?? null)");
  });
});

describe("the customer's own account lookup honours is_active", () => {
  it("so retiring a bad row actually stops it being shown", () => {
    const body = fn(STORAGE, "async getVirtualAccount(userId: string)");
    expect(body).toContain("eq(virtualAccounts.isActive, true)");
  });
});
