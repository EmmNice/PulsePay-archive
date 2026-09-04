/**
 * Two money-path holes and one stale-balance bug, all reported from production.
 *
 * These are source assertions because each is a guard-chain or a single SQL `set` — properties
 * that types cannot express and that no existing integration test covers. Each one, if
 * reintroduced, either loses money or lets someone else spend it.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = (p: string) => readFileSync(join(__dirname, "..", p), "utf8");
const code = (p: string) =>
  SRC(p)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

const ROUTES = code("routes/routes.ts");

describe("a vault withdrawal empties the vault", () => {
  const storage = code("storage.ts");
  const fn =
    storage.slice(
      storage.indexOf("async withdrawFromVault"),
      storage.indexOf("\n  async ", storage.indexOf("async withdrawFromVault") + 10),
    ) || "";

  it("was found, so the assertions below mean something", () => {
    expect(fn).not.toBe("");
  });

  it("zeroes savedAmount in the claim", () => {
    /*
     * THE bug. `saved_amount` is a stored column and the claim set only `isBroken`/`isCompleted`,
     * so a withdrawn vault reported its old balance for ever — "₦1,000.00 of ₦5,000.00 — 20%"
     * with the money already in the wallet. Web hid it by filtering broken rows out of its
     * totals; it was never corrected.
     */
    expect(fn).toMatch(/savedAmount: "0\.00"/);
  });

  it("quotes the payout from the PRE-claim principal, not the zeroed row", () => {
    /*
     * The way this fix could have been catastrophic. `UPDATE … RETURNING` gives the NEW row, so
     * quoting from it after zeroing would pay out nothing and charge no penalty — the vault would
     * be marked broken and the customer's principal would vanish. The pre-claim read must come
     * first and the quote must use it.
     */
    const readAt = fn.indexOf("beforeClaim");
    const quoteAt = fn.indexOf("quoteVaultBreak");
    expect(readAt).toBeGreaterThan(-1);
    expect(quoteAt).toBeGreaterThan(readAt);
    expect(fn).toMatch(/savedAmount: beforeClaim\.savedAmount/);
    expect(fn, "quoting the zeroed row would pay out nothing").not.toMatch(
      /savedAmount: updated\.savedAmount/,
    );
  });

  it("holds the row under FOR UPDATE while it reads the principal", () => {
    // Otherwise two concurrent withdrawals could both read the pre-zero figure.
    expect(fn).toMatch(/\.for\("update"\)/);
  });
});

describe("a matured vault also empties", () => {
  const sweep = code("vault/sweep.ts");

  it("zeroes savedAmount on the maturity payout too", () => {
    // The same stale-balance bug existed on the cron path, where nobody would have seen it.
    expect(sweep).toMatch(/savedAmount: "0\.00"/);
  });

  it("pays out the PRE-claim principal", () => {
    /*
     * Higher stakes than the withdraw path, because this runs unattended: computing the payout
     * from the zeroed row would mark every matured vault complete and credit ₦0, silently, once
     * an hour.
     */
    expect(sweep).toMatch(/const payout = Number\.parseFloat\(beforeClaim\.savedAmount\)/);
    expect(sweep).not.toMatch(/Number\.parseFloat\(claimed\.savedAmount\)/);
  });
});

describe("withdrawing from a vault requires the PIN, server-side", () => {
  const route =
    ROUTES.slice(
      ROUTES.indexOf('app.post("/api/vault/:id/withdraw"'),
      ROUTES.indexOf("app.", ROUTES.indexOf('app.post("/api/vault/:id/withdraw"') + 10),
    ) || "";

  it("was found", () => {
    expect(route).not.toBe("");
  });

  it("enforces the PIN in the guard chain, not in the client", () => {
    /*
     * The hole: the mobile screen verified the PIN and then sent it in a body this route never
     * read. So the PIN was theatre — a session token alone could empty every vault the account
     * owned. A stolen unlocked phone was enough.
     */
    expect(route).toMatch(/requirePinForDebit\(getUserId/);
  });

  it("is rate limited as a money movement", () => {
    expect(route).toMatch(/financialLimiter/);
  });

  it("keeps its single-use claim and idempotency", () => {
    // Both predate this change and must survive it.
    expect(route).toMatch(/idempotent\("vault\.withdraw"/);
  });

  it("still does NOT require KYC or an unlocked account", () => {
    /*
     * Deliberate, and worth pinning so nobody "hardens" it later. Taking your own savings back
     * out has to survive a lockout or a lapsed tier — trapping a customer's principal behind a
     * verification problem is worse than the risk, and the PIN now proves who is asking.
     */
    expect(route).not.toMatch(/requireKycVerified/);
    expect(route).not.toMatch(/requireNoLockout/);
  });
});

describe("spending requires a provisioned funding account", () => {
  const guard = code("requireFundingAccount.ts");

  it("the guard exists and asks the durable question", () => {
    /*
     * The reported breach: an account with NO account number bought a card and paid bills. No
     * guard anywhere required provisioning — `hasVirtualAccount` existed only as a reported flag
     * in a response payload.
     */
    expect(guard).toMatch(/export function requireFundingAccount/);
    expect(guard).toMatch(/isNotNull\(virtualAccounts\.accountNumber\)/);
    // A row can exist with a null or empty number while provisioning is in flight.
    expect(guard).toMatch(/String\(account\.accountNumber\)\.trim\(\)/);
  });

  it("fails CLOSED when the check itself cannot run", () => {
    /*
     * Failing open would restore the exact hole being closed, and would do it precisely when the
     * database is unhealthy — the worst moment to start trusting unverified spend.
     */
    expect(guard).toMatch(/res\.status\(503\)/);
    expect(guard).not.toMatch(/catch[\s\S]{0,120}next\(\)/);
  });

  it("is a SPEND guard, not a login guard", () => {
    // A customer mid-onboarding must still sign in, see their balance and finish KYC — that is
    // how they get an account number at all. Blocking the session would trap them.
    expect(ROUTES).not.toMatch(/isAuthenticated,\s*requireFundingAccount[\s\S]{0,40}auth\/me/);
  });

  it.each([
    ['airtime_enabled'],
    ['data_enabled'],
    ['electricity_enabled'],
    ['cable_enabled'],
  ])("guards the %s bill route", (service) => {
    const at = ROUTES.indexOf(`requireService("${service}")`);
    expect(at).toBeGreaterThan(-1);
    // The guard sits before the service switch on the same chain.
    const chainStart = ROUTES.lastIndexOf("app.post(", at);
    const chain = ROUTES.slice(chainStart, at);
    expect(chain, `${service} route is unguarded`).toMatch(/requireFundingAccount\(getUserId\)/);
  });

  it("guards card creation", () => {
    /*
     * The other half of the reported breach. Card create had only `isAuthenticated` and
     * `checkSuspension` in its chain — everything else was inline.
     */
    const at = ROUTES.indexOf('app.post("/api/cards/create"');
    expect(at).toBeGreaterThan(-1);
    expect(ROUTES.slice(at, at + 260)).toMatch(/requireFundingAccount\(getUserId\)/);
  });
});
