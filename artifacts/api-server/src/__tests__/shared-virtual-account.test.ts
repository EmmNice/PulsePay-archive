/**
 * One account number, one owner — and the two account-number questions fail in
 * opposite directions.
 *
 * ## What happened
 *
 * Two live customers were seen with the SAME account number on their home screens,
 * labelled "Wema Bank (Dev)". The previous provider issued through Wema and used
 * **collection** accounts — shared across customers by design, with the payer
 * identified by a transaction reference, which is why the old DTO carried a `banks[]`
 * array for one reference. That provider was removed on 2026-08-12; the rows were not.
 * And `virtual_accounts.account_number` has no unique constraint — only
 * `account_reference` does — so nothing objected.
 *
 * Three things were live simultaneously: two customers each told to receive money at
 * one number, that number belonging to an account this platform no longer collects
 * from, and inbound attribution taking the FIRST matching row — so a deposit could be
 * credited to the wrong wallet.
 *
 * ## The subtle part, which is what this file exists to protect
 *
 * There are two different questions and they must fail in opposite directions:
 *
 * - **"Is this number one of ours?"** — asked by the external-transfer guard. Must
 *   answer yes whenever it might be, including for a DEACTIVATED row, or the guard
 *   fails open and we disburse to our own customer through 9PSB as though they were a
 *   stranger. `getVirtualAccountByNumber`.
 * - **"Whose is it?"** — decides who receives money. Must refuse rather than guess.
 *   `resolveAccountOwner`.
 *
 * Collapsing these into one function is how the bug is reintroduced. An earlier
 * attempt at this fix added an `is_active` filter to the guard's lookup and was caught
 * by `external-transfer-internal-account-guard.test.ts`, which already pins that
 * property. This file pins the other half.
 */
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
  // Enough to cover the body without depending on brace matching.
  return src.slice(at, at + 2600);
}

describe("attribution refuses to guess an owner", () => {
  it("resolveAccountOwner exists and is the strict one", () => {
    expect(STORAGE).toContain("async resolveAccountOwner(accountNumber: string)");
  });

  it("it considers only active rows", () => {
    const body = fn(STORAGE, "async resolveAccountOwner(");
    expect(body).toContain("eq(virtualAccounts.isActive, true)");
  });

  it("it returns null when more than one row matches, rather than picking one", () => {
    const body = fn(STORAGE, "async resolveAccountOwner(");
    expect(body).toMatch(/rows\.length > 1/);
    expect(body).toMatch(/return null/);
  });

  it("it stops looking after two, because two is enough to know the answer is unsafe", () => {
    expect(fn(STORAGE, "async resolveAccountOwner(")).toContain(".limit(2)");
  });
});

describe("the internal-account guard still fails CLOSED", () => {
  it("getVirtualAccountByNumber does not filter on is_active", () => {
    /*
     * A deactivated account is still ours. Filtering here would make the external
     * transfer guard fail open — the exact regression
     * external-transfer-internal-account-guard.test.ts catches.
     */
    const body = fn(STORAGE, "async getVirtualAccountByNumber(");
    const whereClause = body.slice(body.indexOf(".where("), body.indexOf(".where(") + 200);
    expect(whereClause).not.toContain("isActive");
  });

  it("and it still answers when several rows match", () => {
    // Any match is a sufficient answer to "is this one of ours?".
    const body = fn(STORAGE, "async getVirtualAccountByNumber(");
    expect(body).toContain("return { ...va, user:");
  });
});

describe("inbound credits are attributed through the strict resolver", () => {
  it("the webhook uses resolveAccountOwner, not a raw first-row read", () => {
    expect(WEBHOOK).toContain("storage.resolveAccountOwner(evt.accountNumber)");
  });

  it("the webhook no longer takes the first matching row itself, anywhere in the file", () => {
    /*
     * Comments stripped first: the note explaining the fix quotes the old
     * `const [va] = ...` verbatim, and a quotation must not read as live code.
     *
     * "anywhere in the file" is deliberate — there were TWO of these. The second,
     * `userIdForAccount`, fed the security-event record for a KYC upgrade
     * disagreement, so an ambiguous number would have attributed that audit row to an
     * arbitrary customer.
     */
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
    /*
     * `wallet_account_reference` is the retired provider's reference renamed, so every
     * customer of that era has it set. Judging on it alone reported "you have an
     * account" to people holding a dead one, and hid the button that would give them
     * a real one.
     */
    expect(ONBOARDING).toContain("isCurrentProviderAccount(virtualAccount)");
    expect(ONBOARDING).toMatch(/virtualAccount !== undefined/);
  });

  it("the status route looks the account up and passes it in", () => {
    expect(ONBOARDING).toContain("buildOnboardingStatus(user, account ?? null)");
  });
});

describe("the customer's own account lookup honours is_active", () => {
  it("so retiring a bad row actually stops it being shown", () => {
    // is_active existed on this table from the start and nothing filtered on it, which
    // made deactivation — the remedy — have no visible effect.
    const body = fn(STORAGE, "async getVirtualAccount(userId: string)");
    expect(body).toContain("eq(virtualAccounts.isActive, true)");
  });
});
