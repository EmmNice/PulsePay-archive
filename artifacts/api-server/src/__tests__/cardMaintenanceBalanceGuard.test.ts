/**
 * The maintenance-fee cron must never destroy a card that still holds money.
 *
 * ## What happened in production
 *
 * Card #4 was terminated by the NSF branch of the maintenance cron **carrying a $5,000 balance.**
 * Card #3 is frozen at day 7 with $2.18 on it, on the same path to the same end.
 *
 * Neither customer refused to pay. The fee is collected from the NGN WALLET only — the debit is
 * guarded by `wallets.balance >= feeNgn` — so a fully funded USD card whose owner happens to hold
 * ₦0.30 in their naira wallet is indistinguishable, to this code, from someone who will not pay.
 * The money was there the whole time, in the one place the fee logic does not look.
 *
 * Termination is irreversible at the issuer. So the outcome was: destroy a customer's own balance
 * in order to collect a two-dollar fee. That trade is never correct at any ratio, and the code had
 * no check for it whatsoever.
 *
 * ## Why this guard refuses rather than refunds
 *
 * The specified fix is a waterfall — take the fee from the card's own balance first — plus an
 * automatic residual refund before closing the card. Both are substantial changes to a live money
 * path and are being built separately.
 *
 * This guard is the conservative stop-loss in the meantime, and it is deliberately the *smallest
 * possible* change: it removes a destructive action and adds nothing. A card with a balance stays
 * FROZEN — which is the state it is already in when this branch runs — and is reported at high
 * severity for an operator. The arrears remain owed and collectable. The balance remains the
 * customer's. Nothing new can fail, because nothing new happens.
 *
 * ## Why source assertions
 *
 * The branch lives inside a cron closure in `registerRoutes`, reachable only by booting the whole
 * server against a live issuer. The properties that matter are structural — that the check exists,
 * that it precedes the termination call, and that it fails safe — and each is checked below.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const ROUTES = strip(readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8"));
const TELEMETRY = readFileSync(join(__dirname, "..", "securityTelemetry.ts"), "utf8");

/** The `stage === "terminate"` branch of the maintenance cron. */
const TERMINATE_BRANCH = (() => {
  const at = ROUTES.indexOf('} else if (stage === "terminate")');
  expect(at, "the terminate branch could not be located").toBeGreaterThan(-1);
  return ROUTES.slice(at, at + 2600);
})();

describe("the branch under test was found", () => {
  it("still calls TERMINATE, so these assertions are about live code", () => {
    expect(TERMINATE_BRANCH).toMatch(/action: "TERMINATE"/);
  });
});

describe("a card holding money is not terminated", () => {
  it("reads the card balance before deciding", () => {
    expect(TERMINATE_BRANCH).toMatch(/const heldBalance = Number\.parseFloat/);
  });

  it("bails out when there is any balance at all", () => {
    /*
     * `> 0`, not a threshold. There is no amount of a customer's money small enough to be worth
     * destroying to collect a fee — $2.18 is as wrong as $5,000, just cheaper.
     */
    expect(TERMINATE_BRANCH).toMatch(/heldBalance > 0/);
    expect(TERMINATE_BRANCH).toMatch(/continue;/);
  });

  it("treats an unparseable balance as money, not as zero", () => {
    /*
     * The fail-safe direction. An unreadable balance means we do not know what is on the card, and
     * not knowing is not a licence to destroy it. `Number.parseFloat("")` is NaN, and NaN > 0 is
     * false — so without the explicit `!isFinite` check, a null or empty balance would fall
     * straight through to termination.
     */
    expect(TERMINATE_BRANCH).toMatch(/!Number\.isFinite\(heldBalance\) \|\| heldBalance > 0/);
  });

  it("checks the balance BEFORE the termination call, not after", () => {
    // After would be worthless: the card is already destroyed at the issuer.
    const guardAt = TERMINATE_BRANCH.indexOf("heldBalance");
    const terminateAt = TERMINATE_BRANCH.indexOf('action: "TERMINATE"');
    expect(guardAt).toBeGreaterThan(-1);
    expect(terminateAt).toBeGreaterThan(guardAt);
  });

  it("checks the balance BEFORE advancing nsfDay", () => {
    /*
     * Otherwise the card would be recorded as having reached the termination stage while still
     * alive, and the next pass would see a card already at day 10 and skip straight past the
     * warnings. The guard has to leave the row exactly as it found it.
     */
    const guardAt = TERMINATE_BRANCH.indexOf("heldBalance");
    const nsfDayAt = TERMINATE_BRANCH.indexOf("nsfDay: stageDay");
    expect(nsfDayAt).toBeGreaterThan(guardAt);
  });
});

describe("a refusal is reported, not swallowed", () => {
  it("logs loudly, because an unclosable card needs a human", () => {
    expect(TERMINATE_BRANCH).toMatch(/REFUSING to terminate/);
    expect(TERMINATE_BRANCH).toMatch(/console\.error/);
  });

  it("raises a security event so it appears in the operator queue", () => {
    // A `console.error` in a cron is invisible in practice. The event is the durable record.
    expect(TERMINATE_BRANCH).toMatch(/card_termination_blocked_balance/);
  });

  it("the event is registered at high severity", () => {
    /*
     * Not a warning. It means a customer is in arrears on a card that holds their money, and the
     * card cannot be closed until the residual is refunded or the arrears are taken from it.
     */
    expect(TELEMETRY).toMatch(/\| "card_termination_blocked_balance"/);
    expect(TELEMETRY).toMatch(/card_termination_blocked_balance: "high"/);
  });

  it("the event failure is swallowed, so telemetry cannot cause a termination", () => {
    /*
     * The one place a `.catch(() => {})` is right here: if writing the audit row fails, the card
     * must still NOT be terminated. An exception escaping the guard would be the worst outcome —
     * it would abort before `continue` and the loop's own error handling might carry on.
     */
    const eventCall = TERMINATE_BRANCH.slice(
      TERMINATE_BRANCH.indexOf("card_termination_blocked_balance"),
      TERMINATE_BRANCH.indexOf("continue;", TERMINATE_BRANCH.indexOf("card_termination_blocked_balance")),
    );
    expect(eventCall).toMatch(/\.catch\(\(\) => \{\}\)/);
  });
});

/*
 * This block used to pin the DEFECT — that the fee was collected from the NGN wallet only — with
 * a note saying "if the waterfall has landed, update this test rather than deleting it".
 *
 * It has landed. So the assertion is inverted rather than removed: the same property is still
 * under test, now from the other side. The wallet must NOT be the only source considered, and the
 * card's own balance must be reached first. Deleting it would have left the root cause unpinned
 * again, which is how it went unnoticed the first time.
 *
 * The waterfall's own arithmetic is covered exhaustively in cards/__tests__/feeWaterfall.test.ts,
 * and the wiring — read inside the transaction, guard in the WHERE clause, ledger per source — in
 * cardMaintenanceWaterfallWiring.test.ts. These two only assert the defect cannot come back.
 */
describe("the root cause is fixed: the fee is no longer wallet-only", () => {
  /** The body of `chargeMaintenance`, which is where the source is chosen. */
  const CHARGE = (() => {
    const at = ROUTES.indexOf("async function chargeMaintenance");
    expect(at, "chargeMaintenance could not be located").toBeGreaterThan(-1);
    return ROUTES.slice(at, ROUTES.indexOf("async function runCardMaintenance"));
  })();

  it("asks the waterfall where to collect from", () => {
    expect(CHARGE).toMatch(/planFeeCollection\(/);
  });

  it("still reaches the wallet, which remains a valid last resort", () => {
    // The fix is not "stop using the wallet" — it is "stop using ONLY the wallet".
    expect(CHARGE).toMatch(/update\(wallets\)/);
  });

  it("considers the card's own balance BEFORE the wallet debit", () => {
    /*
     * The ordering is the fix. A USD fee on a USD card holding USD comes off the card; the wallet
     * is only reached when the card cannot cover it. If the wallet debit were reached first this
     * would pass every other assertion here and still be the original bug.
     */
    const planAt = CHARGE.indexOf("planFeeCollection(");
    const walletDebitAt = CHARGE.indexOf("update(wallets)");
    expect(planAt).toBeGreaterThan(-1);
    expect(walletDebitAt).toBeGreaterThan(planAt);
  });

  it("debits the card balance under a guard of its own", () => {
    /*
     * The plan compared a balance it read; a concurrent spend can land between the read and the
     * debit. So the card debit carries the same `>= amount` guard in its WHERE clause that the
     * wallet debit always had, or the new source can overdraw where the old one could not.
     */
    expect(CHARGE).toMatch(
      /virtualCards\.balance\} >= \$\{amountUsd\.toFixed\(2\)\}::numeric/,
    );
    expect(CHARGE).toMatch(
      /virtualCards\.balance\} >= \$\{amountNgn\.toFixed\(2\)\}::numeric/,
    );
  });

  it("escalates to NSF only when the waterfall found no source at all", () => {
    /*
     * The NSF throw must be gated on `!decided.source` — the waterfall's own verdict — and not on
     * the wallet balance. Gating it on the wallet is the defect restated.
     */
    expect(CHARGE).toMatch(/if \(!decided\.source\) throw new Error\("CARD_FEE_NSF"\)/);
  });
});
