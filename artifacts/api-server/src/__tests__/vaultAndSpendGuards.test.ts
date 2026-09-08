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

describe("a vault withdrawal is held, not paid", () => {
  const storage = code("storage.ts");
  const withdraw =
    storage.slice(
      storage.indexOf("async withdrawFromVault"),
      storage.indexOf("\n  async ", storage.indexOf("async withdrawFromVault") + 10),
    ) || "";
  const settle = code("vault/settle.ts");

  it("the withdraw path was found", () => {
    expect(withdraw).not.toBe("");
  });

  it("credits NOTHING at request time", () => {
    /*
     * The behavioural core of the hold, and a source assertion because no type expresses it. If
     * the withdraw path ever credits again, the thirty minutes become paperwork protecting
     * nothing: the money is spendable the instant it is taken, which is the state that let a
     * stolen unlocked phone empty every vault on an account with nobody able to intervene.
     */
    expect(withdraw, "a wallet balance must not change at request time").not.toMatch(
      /update\(wallets\)/,
    );
    expect(withdraw, "no ledger row may be written for money that has not moved").not.toMatch(
      /insert\(transactions\)/,
    );
    expect(withdraw, "a cancelled payout must never have booked revenue").not.toMatch(
      /insert\(platformRevenue\)/,
    );
  });

  it("records the payout with a server-computed availableAt", () => {
    // The hold length must come from the policy module, not be inlined here — the app's
    // countdown, the email and the settlement job all read that one constant.
    expect(withdraw).toMatch(/insert\(vaultPayouts\)/);
    expect(withdraw).toMatch(/availableAt: payoutAvailableAt\(/);
    expect(withdraw).toMatch(/grossAmount: saved\.toFixed\(2\)/);
  });

  it("settlement refuses a payout that is not yet due", () => {
    /*
     * Both the pre-read and the claim must carry the `available_at` predicate. Dropping it from
     * either one pays out instantly through a code path that still looks like it delays.
     */
    const guards = settle.match(/availableAt\} <= /g) ?? [];
    expect(guards.length, "pre-read, claim and batch selection must all gate on availableAt")
      .toBeGreaterThanOrEqual(3);
  });

  it("settlement is what writes the ledger and books the fee", () => {
    expect(settle).toMatch(/insert\(transactions\)/);
    expect(settle).toMatch(/insert\(platformRevenue\)/);
    // Gross credit then explicit penalty debit — the double entry a customer can reconcile.
    expect(settle).toMatch(/type: "vault_withdrawal"/);
    expect(settle).toMatch(/type: "vault_break_penalty"/);
  });

  it("settlement quotes the payout from the row, and refuses figures that do not reconcile", () => {
    // gross − penalty − net must be zero. Paying out an unjustifiable number is worse than
    // parking the row for an operator.
    expect(settle).toMatch(/gross - penalty - net/);
    expect(settle).toMatch(/status: "failed"/);
  });

  it("cancellation restores the recorded principal, not a recomputed guess", () => {
    /*
     * The claim zeroed `saved_amount`, so `gross_amount` on the payout row is the only surviving
     * record of what the vault held. Restoring anything else — including a re-read of the vault —
     * would restore zero.
     */
    const cancel =
      storage.slice(
        storage.indexOf("async cancelVaultPayout"),
        storage.indexOf("\n  async ", storage.indexOf("async cancelVaultPayout") + 10),
      ) || "";
    expect(cancel).not.toBe("");
    expect(cancel).toMatch(/savedAmount: cancelled\.grossAmount/);
    expect(cancel).toMatch(/isBroken: false/);
    // Claim-once, so a cancel cannot race a credit and win twice.
    expect(cancel).toMatch(/eq\(vaultPayouts\.status, PAYOUT_PENDING\)/);
    // And it must never credit a wallet — nothing was ever debited from one.
    expect(cancel).not.toMatch(/update\(wallets\)/);
  });

  it("the settlement cron runs far more often than the hold is long", () => {
    /*
     * A thirty-minute hold drained by the HOURLY vault sweep would make customers wait 30–90
     * minutes for money we named a specific arrival time for in an email. The two crons are
     * deliberately separate.
     */
    const at = ROUTES.indexOf("startVaultPayoutSettlement");
    expect(at).toBeGreaterThan(-1);
    // Scoped to this cron's own setInterval line — the neighbouring sweepers legitimately use
    // hourly intervals, and a loose window would read one of theirs.
    const intervalAt = ROUTES.indexOf("setInterval", at);
    const line = ROUTES.slice(intervalAt, ROUTES.indexOf("\n", intervalAt));
    expect(line).toMatch(/60 \* 1000/);
    expect(line).not.toMatch(/60 \* 60 \* 1000/);
  });

  it("the cancel route is rate limited but deliberately needs NO PIN", () => {
    /*
     * Worth pinning so nobody "hardens" it. Cancelling moves no money outward — it returns the
     * customer's own principal to their own vault — and the worst an attacker achieves is
     * stopping a withdrawal, which is the safe outcome of every scenario the hold exists for.
     * Requiring a PIN would mean a customer who has just read "this wasn't you" cannot act on it
     * if the attacker changed their PIN, which is the case that matters most.
     */
    const at = ROUTES.indexOf('app.post("/api/vault/payouts/:id/cancel"');
    expect(at).toBeGreaterThan(-1);
    const chain = ROUTES.slice(at, ROUTES.indexOf("async (req", at));
    expect(chain).toMatch(/financialLimiter/);
    expect(chain).not.toMatch(/requirePinForDebit/);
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
    /*
     * Bounded to the end of the registration LINE, not to a fixed 260 characters.
     *
     * The fixed window broke when the chain grew — `financialLimiter` and
     * `requirePinForDebit(getUserId, "card_create")` were inserted ahead of `idempotent`, pushing
     * `requireFundingAccount` past character 260 and failing a guard that was still present. A
     * window that can under-read is also one that can over-read into the next route and pass for
     * the wrong reason.
     */
    const registration = ROUTES.slice(at, ROUTES.indexOf("\n", at));
    expect(registration).toMatch(/requireFundingAccount\(getUserId\)/);
  });
});
