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
    expect(fn).toMatch(/savedAmount: "0\.00"/);
  });

  it("quotes the payout from the PRE-claim principal, not the zeroed row", () => {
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
    expect(fn).toMatch(/\.for\("update"\)/);
  });
});

describe("a matured vault also empties", () => {
  const sweep = code("vault/sweep.ts");

  it("zeroes savedAmount on the maturity payout too", () => {
    expect(sweep).toMatch(/savedAmount: "0\.00"/);
  });

  it("pays out the PRE-claim principal", () => {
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
    expect(route).toMatch(/requirePinForDebit\(getUserId/);
  });

  it("is rate limited as a money movement", () => {
    expect(route).toMatch(/financialLimiter/);
  });

  it("keeps its single-use claim and idempotency", () => {
    expect(route).toMatch(/idempotent\("vault\.withdraw"/);
  });

  it("still does NOT require KYC or an unlocked account", () => {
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
    expect(withdraw).toMatch(/insert\(vaultPayouts\)/);
    expect(withdraw).toMatch(/availableAt: payoutAvailableAt\(/);
    expect(withdraw).toMatch(/grossAmount: saved\.toFixed\(2\)/);
  });

  it("settlement refuses a payout that is not yet due", () => {
    const guards = settle.match(/availableAt\} <= /g) ?? [];
    expect(guards.length, "pre-read, claim and batch selection must all gate on availableAt")
      .toBeGreaterThanOrEqual(3);
  });

  it("settlement is what writes the ledger and books the fee", () => {
    expect(settle).toMatch(/insert\(transactions\)/);
    expect(settle).toMatch(/insert\(platformRevenue\)/);
    expect(settle).toMatch(/type: "vault_withdrawal"/);
    expect(settle).toMatch(/type: "vault_break_penalty"/);
  });

  it("settlement quotes the payout from the row, and refuses figures that do not reconcile", () => {
    expect(settle).toMatch(/gross - penalty - net/);
    expect(settle).toMatch(/status: "failed"/);
  });

  it("cancellation restores the recorded principal, not a recomputed guess", () => {
    const cancel =
      storage.slice(
        storage.indexOf("async cancelVaultPayout"),
        storage.indexOf("\n  async ", storage.indexOf("async cancelVaultPayout") + 10),
      ) || "";
    expect(cancel).not.toBe("");
    expect(cancel).toMatch(/savedAmount: cancelled\.grossAmount/);
    expect(cancel).toMatch(/isBroken: false/);
    expect(cancel).toMatch(/eq\(vaultPayouts\.status, PAYOUT_PENDING\)/);
    expect(cancel).not.toMatch(/update\(wallets\)/);
  });

  it("the settlement cron runs far more often than the hold is long", () => {
    const at = ROUTES.indexOf("startVaultPayoutSettlement");
    expect(at).toBeGreaterThan(-1);
    const intervalAt = ROUTES.indexOf("intervalMs:", at);
    expect(intervalAt).toBeGreaterThan(-1);
    const line = ROUTES.slice(intervalAt, ROUTES.indexOf(",", intervalAt));
    expect(line).toMatch(/60 \* 1000/);
    expect(line).not.toMatch(/60 \* 60 \* 1000/);
  });

  it("the cancel route is rate limited but deliberately needs NO PIN", () => {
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
    expect(guard).toMatch(/export function requireFundingAccount/);
    expect(guard).toMatch(/isNotNull\(virtualAccounts\.accountNumber\)/);
    expect(guard).toMatch(/String\(account\.accountNumber\)\.trim\(\)/);
  });

  it("fails CLOSED when the check itself cannot run", () => {
    expect(guard).toMatch(/res\.status\(503\)/);
    expect(guard).not.toMatch(/catch[\s\S]{0,120}next\(\)/);
  });

  it("is a SPEND guard, not a login guard", () => {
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
    const chainStart = ROUTES.lastIndexOf("app.post(", at);
    const chain = ROUTES.slice(chainStart, at);
    expect(chain, `${service} route is unguarded`).toMatch(/requireFundingAccount\(getUserId\)/);
  });

  it("guards card creation", () => {
    const at = ROUTES.indexOf('app.post("/api/cards/create"');
    expect(at).toBeGreaterThan(-1);
    const registration = ROUTES.slice(at, ROUTES.indexOf("\n", at));
    expect(registration).toMatch(/requireFundingAccount\(getUserId\)/);
  });
});

describe("an empty vault cannot be withdrawn from", () => {
  const storage = code("storage.ts");
  const fn =
    storage.slice(
      storage.indexOf("async withdrawFromVault"),
      storage.indexOf("\n  async ", storage.indexOf("async withdrawFromVault") + 10),
    ) || "";

  it("was found, so the assertions below mean something", () => {
    expect(fn).not.toBe("");
  });

  it("refuses a zero or negative principal", () => {
    expect(fn).toMatch(/principal\s*<=\s*0/);
    expect(fn).toMatch(/nothing to withdraw/i);
  });

  it("checks BEFORE the claim, so a refusal mutates nothing", () => {
    const guardAt = fn.search(/principal\s*<=\s*0/);
    const claimAt = fn.indexOf("isBroken: true");
    expect(guardAt).toBeGreaterThan(-1);
    expect(claimAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(claimAt);
  });

  it("reads the principal from the FOR UPDATE row, so a deposit cannot race it", () => {
    expect(fn).toMatch(/const principal = Number\(beforeClaim\.savedAmount\)/);
    expect(fn).toMatch(/\.for\("update"\)/);
  });

  it("answers 400, not 500 — it is a refusal the customer can act on", () => {
    const at = ROUTES.indexOf('app.post("/api/vault/:id/withdraw"');
    const body = ROUTES.slice(at, ROUTES.indexOf('app.post("/api/vault/:id/close"', at));
    expect(body).toMatch(/nothing to withdraw/i);
    expect(body).toMatch(/\?\s*400/);
  });
});

describe("an empty vault can be closed, and only an empty one", () => {
  const storage = code("storage.ts");
  const fn =
    storage.slice(
      storage.indexOf("async closeEmptyVault"),
      storage.indexOf("\n  async ", storage.indexOf("async closeEmptyVault") + 10),
    ) || "";

  it("exists at all — there was previously no way to remove a vault", () => {
    expect(fn).not.toBe("");
    expect(ROUTES).toMatch(/app\.post\(\s*"\/api\/vault\/:id\/close"/);
  });

  it("tests emptiness INSIDE the update, not in a preceding read", () => {
    const updateAt = fn.indexOf(".update(vaultSavings)");
    expect(updateAt, "the close must issue an UPDATE on vault_savings").toBeGreaterThan(-1);
    const statement = fn.slice(updateAt, fn.indexOf(".returning()", updateAt));
    expect(statement).toMatch(/isBroken: true/);
    expect(statement, "emptiness must be part of the UPDATE's own WHERE").toMatch(
      /eq\(vaultSavings\.savedAmount, "0\.00"\)/,
    );
  });

  it("scopes the close to the owner and to an unclosed vault", () => {
    expect(fn).toMatch(/eq\(vaultSavings\.userId, userId\)/);
    expect(fn).toMatch(/eq\(vaultSavings\.isBroken, false\)/);
  });

  it("refuses while a payout is pending", () => {
    expect(fn).toMatch(/vaultPayouts\.status, "pending"/);
    expect(fn).toMatch(/withdrawal in progress/i);
  });

  it("never moves money: no wallet, no ledger, no payout row", () => {
    expect(fn).not.toMatch(/creditWallet|debitWallet|insert\(transactions\)|insert\(vaultPayouts\)/);
    expect(fn).not.toMatch(/savedAmount:\s*"/);
  });

  it("cancels the vault's auto-fund schedule, in the same transaction", () => {
    expect(fn).toMatch(/deactivateSchedulesForVault\(tx, vaultId, "vault_cancelled"\)/);
  });

  it("does not confirm the existence of somebody else's vault", () => {
    const reread = fn.slice(fn.indexOf("if (!closed)"));
    expect(reread).toMatch(/eq\(vaultSavings\.userId, userId\)/);
  });

  it("is not PIN-gated, and is still suspension- and rate-limited", () => {
    const at = ROUTES.indexOf('app.post(\n    "/api/vault/:id/close"');
    const body = ROUTES.slice(at, at + 900);
    expect(body).toMatch(/isAuthenticated/);
    expect(body).toMatch(/checkSuspension/);
    expect(body).toMatch(/financialLimiter/);
    expect(body).toMatch(/idempotent\("vault\.close"/);
    expect(body).not.toMatch(/requirePinForDebit/);
  });

  it("answers 409 for the two states that are facts rather than client errors", () => {
    const at = ROUTES.indexOf('app.post(\n    "/api/vault/:id/close"');
    const body = ROUTES.slice(at, ROUTES.indexOf("app.post(", at + 10));
    expect(body).toMatch(/still holds money\|withdrawal in progress/);
    expect(body).toMatch(/409/);
  });
});

describe("neither app offers a withdrawal it cannot honour", () => {
  const mobile = readFileSync(
    join(__dirname, "..", "..", "..", "pulsepay-mobile", "app", "vault-detail.tsx"),
    "utf8",
  );
  const web = readFileSync(
    join(__dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "Vault.tsx"),
    "utf8",
  );

  it("both gate the confirm button on the payout's VALUE, not just its arrival", () => {
    expect(mobile).toMatch(/quote\.payout <= 0/);
    expect(web).toMatch(/payout <= 0/);
  });

  it("both offer a close control at a zero balance", () => {
    expect(mobile).toMatch(/testID="button-vault-close"/);
    expect(web).toMatch(/button-close-vault-/);
  });

  it("neither offers close on a FUNDED vault — withdrawal is the only way money leaves", () => {
    expect(mobile).toMatch(/vault\.balance <= 0/);
    expect(web).toMatch(/parseFloat\(v\.savedAmount\) <= 0/);
  });
});
