/**
 * The maintenance fee is collected from wherever the customer's money actually is.
 *
 * ## The defect this closes
 *
 * `chargeMaintenance` debited the NGN wallet and nothing else, guarded by
 * `wallets.balance >= feeNgn`. A fully funded USD card whose owner held ₦0.30 in their naira
 * wallet was therefore indistinguishable, to that code, from a customer who would not pay:
 * charge fails → NSF → freeze → escalation → termination.
 *
 * That is what happened. Card #3 sat frozen holding $2.18 against a ~$2 fee. Card #4 was
 * terminated outright with ₦5,000 on it. Neither customer was short of money; both were short of
 * money *in the one place the fee logic looked*.
 *
 * `cards/feeWaterfall.ts` decides the source — card's own balance → another NGN card → wallet —
 * and is covered exhaustively by `cards/__tests__/feeWaterfall.test.ts` (22 cases, no database).
 * **This file covers the wiring**, which is the half that can silently undo it: reading a balance
 * outside the transaction, debiting without a guard, writing the ledger row against the wrong
 * card, or gating the NSF escalation on the wallet again.
 *
 * ## Why these are source assertions
 *
 * `chargeMaintenance` is a closure inside `startCardMaintenanceCron`, itself inside
 * `registerRoutes`. It is not exported and not reachable without booting the whole server against
 * a live issuer and a real database. The same constraint produced the source-assertion style in
 * `cardMaintenanceBalanceGuard.test.ts`, and this follows it.
 *
 * The limitation, stated plainly: these prove the *structure* is right — that the read is on the
 * transaction handle, that the guard is in the WHERE clause, that the branches write the ledger
 * rows they should. They do NOT prove the money moves correctly at runtime. Only the pure module's
 * tests do arithmetic, and only production does the rest. Do not read a pass here as "the fee was
 * collected".
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const ROUTES = strip(readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8"));

/** The whole of `chargeMaintenance`, ending where the cron's loop begins. */
const CHARGE = (() => {
  const at = ROUTES.indexOf("async function chargeMaintenance");
  const end = ROUTES.indexOf("async function runCardMaintenance");
  expect(at, "chargeMaintenance could not be located").toBeGreaterThan(-1);
  expect(end, "runCardMaintenance could not be located").toBeGreaterThan(at);
  return ROUTES.slice(at, end);
})();

/** The cron loop that calls it, for the logging assertions. */
const RUN = (() => {
  const at = ROUTES.indexOf("async function runCardMaintenance");
  return ROUTES.slice(at, at + 9000);
})();

const branch = (source: "usd_card" | "ngn_card") => {
  const at = CHARGE.indexOf(`decided.source === "${source}"`);
  expect(at, `the ${source} branch could not be located`).toBeGreaterThan(-1);
  // Each branch ends at its own `return "charged"`.
  const end = CHARGE.indexOf('return "charged"', at);
  expect(end).toBeGreaterThan(at);
  return CHARGE.slice(at, end);
};

const USD_CARD_BRANCH = branch("usd_card");
const NGN_CARD_BRANCH = branch("ngn_card");
/** The wallet path is the fall-through after both card branches have returned. */
const WALLET_BRANCH = CHARGE.slice(CHARGE.indexOf("update(wallets)"));

describe("the code under test is the live path", () => {
  it("chargeMaintenance still calls the waterfall", () => {
    expect(CHARGE).toMatch(/feeWaterfall\.planFeeCollection\(/);
  });

  it("the cron still calls chargeMaintenance", () => {
    expect(RUN).toMatch(/await chargeMaintenance\(\{/);
  });

  it("the module is imported, not reimplemented inline", () => {
    /*
     * The decision has to come from the pure module. A second copy of the ordering inside
     * routes.ts would drift from the 22 tests that check it, and the drift would be invisible.
     */
    expect(ROUTES).toMatch(/import \* as feeWaterfall from "\.\.\/cards\/feeWaterfall"/);
  });
});

describe("every balance the decision rests on is read inside the transaction", () => {
  it("the target card's balance is the row the claim returned, not the cron's stale copy", () => {
    /*
     * `card.balance` was selected by the cron's opening query, potentially minutes earlier and
     * before any lock. `claimed` is the row returned by the claiming UPDATE, so it is both fresh
     * and locked. Passing the stale value would mean deciding to freeze a card on a balance that
     * had since changed.
     */
    expect(CHARGE).toMatch(/balance: claimed\.balance/);
    expect(CHARGE).not.toMatch(/balance: card\.balance/);
  });

  it("the other NGN card is read on the transaction handle", () => {
    const query = CHARGE.slice(CHARGE.indexOf("const [otherNgnCard]"));
    expect(query.slice(0, 200)).toMatch(/await tx\s*\n?\s*\.select/);
  });

  it("the wallet is read on the transaction handle", () => {
    const query = CHARGE.slice(CHARGE.indexOf("const [walletRow]"));
    expect(query.slice(0, 200)).toMatch(/await tx\s*\n?\s*\.select/);
  });

  it("no candidate balance is read from `db` outside the transaction", () => {
    /*
     * A read on `db` inside a `db.transaction` callback runs on a DIFFERENT connection, outside
     * the transaction, seeing a different snapshot and holding no lock. It is the specific
     * mistake that makes a guarded debit useless.
     */
    const txBody = CHARGE.slice(CHARGE.indexOf("db.transaction"));
    expect(txBody).not.toMatch(/await db\s*\n?\s*\.select/);
    expect(txBody).not.toMatch(/await db\s*\n?\s*\.update/);
  });
});

describe("the other-NGN-card lookup selects a card that can actually be debited", () => {
  const QUERY = CHARGE.slice(
    CHARGE.indexOf("const [otherNgnCard]"),
    CHARGE.indexOf("const [walletRow]"),
  );

  it("belongs to the same customer", () => {
    expect(QUERY).toMatch(/eq\(virtualCards\.userId, card\.userId\)/);
  });

  it("is not the target card itself", () => {
    /*
     * Without this the target card would be found as its own "other" source, and a USD card
     * unable to cover the fee in dollars could be debited a naira amount off the same balance.
     */
    expect(QUERY).toMatch(/ne\(virtualCards\.id, card\.id\)/);
  });

  it("is denominated in NGN, case-insensitively and null-safely", () => {
    // `currency` is nullable with a default, so a bare comparison would drop rows.
    expect(QUERY).toMatch(/upper\(coalesce\(\$\{virtualCards\.currency\}, ''\)\) = 'NGN'/);
  });

  it("cannot be a terminated card", () => {
    /*
     * MAINTENANCE_ELIGIBLE_STATUSES is `active` and `frozen` — the same pair `isCollectable`
     * accepts. A terminated card's balance is money owed back to the customer, and the issuer
     * would not honour a debit against it anyway.
     */
    expect(QUERY).toMatch(/inArray\(\s*virtualCards\.status,\s*\[\.\.\.cardFees\.MAINTENANCE_ELIGIBLE_STATUSES\]/);
  });

  it("takes the highest balance, compared as a number and not as text", () => {
    /*
     * `balance` is a numeric column; ordering it as text ranks '900' above '1000'. That would
     * pick the card least able to absorb the fee and could empty a dust card while a funded one
     * sat untouched.
     */
    expect(QUERY).toMatch(/orderBy\(desc\(sql`\$\{virtualCards\.balance\}::numeric`\)\)/);
    expect(QUERY).toMatch(/\.limit\(1\)/);
  });
});

describe("the status handed to the waterfall is the one that lets a frozen card pay", () => {
  it("passes the pre-claim status, not the status the claim just overwrote", () => {
    /*
     * The claim sets `status: "active"` when it is lifting an NSF freeze, so `claimed.status`
     * would never show this call site a frozen card. A frozen card being debitable is the case
     * that matters most: by the time a fee is overdue the card has usually already been frozen
     * for non-payment, and refusing to collect from it makes the freeze permanently block the
     * payment that would lift it. That is the trap card #3 was in.
     */
    const planCall = CHARGE.slice(
      CHARGE.indexOf("feeWaterfall.planFeeCollection({"),
      CHARGE.indexOf("plan = decided"),
    );
    expect(planCall).toMatch(/status: card\.status/);
    expect(planCall).not.toMatch(/status: claimed\.status/);
  });

  it("passes the operator's price and the rate it was read at, not constants", () => {
    const planCall = CHARGE.slice(
      CHARGE.indexOf("feeWaterfall.planFeeCollection({"),
      CHARGE.indexOf("plan = decided"),
    );
    expect(planCall).toMatch(/feeUsd,/);
    expect(planCall).toMatch(/fxRate: fxBaseRate/);
  });
});

describe("each source is debited under its own guard", () => {
  it("the USD card debit re-checks the balance in the WHERE clause", () => {
    expect(USD_CARD_BRANCH).toMatch(
      /\$\{virtualCards\.id\} = \$\{card\.id\} AND \$\{virtualCards\.balance\} >= \$\{amountUsd\.toFixed\(2\)\}::numeric/,
    );
  });

  it("the NGN card debit re-checks the balance in the WHERE clause", () => {
    expect(NGN_CARD_BRANCH).toMatch(
      /\$\{virtualCards\.cardId\} = \$\{otherNgnCard\.cardId\} AND \$\{virtualCards\.balance\} >= \$\{amountNgn\.toFixed\(2\)\}::numeric/,
    );
  });

  it("the wallet debit keeps the guard it always had", () => {
    expect(WALLET_BRANCH).toMatch(
      /\$\{wallets\.id\} = \$\{walletId\} AND \$\{wallets\.balance\} >= \$\{feeNgn\.toFixed\(2\)\}::numeric/,
    );
  });

  it("a debit that matched no row is treated as NSF, never as success", () => {
    /*
     * `!debited` means the guard rejected it — a concurrent spend landed between the plan and the
     * debit. Continuing from there would clear the arrears without taking any money.
     */
    expect(USD_CARD_BRANCH).toMatch(/if \(!debitedCard\) throw new Error\("CARD_FEE_NSF"\)/);
    expect(NGN_CARD_BRANCH).toMatch(/if \(!debitedCard\) throw new Error\("CARD_FEE_NSF"\)/);
    expect(WALLET_BRANCH).toMatch(/if \(!debited\) throw new Error\("CARD_FEE_NSF"\)/);
  });

  it("only one source is debited per charge", () => {
    /*
     * Each branch returns. If a branch fell through, the fee would be taken twice from two
     * different places — the customer paying double while the ledger showed one fee.
     */
    expect(USD_CARD_BRANCH).not.toMatch(/update\(wallets\)/);
    expect(NGN_CARD_BRANCH).not.toMatch(/update\(wallets\)/);
    const usdAt = CHARGE.indexOf('decided.source === "usd_card"');
    const returnAt = CHARGE.indexOf('return "charged"', usdAt);
    const ngnAt = CHARGE.indexOf('decided.source === "ngn_card"');
    expect(returnAt).toBeLessThan(ngnAt);
  });
});

describe("the ledger row lands on whatever actually paid", () => {
  it("a card-paid fee is recorded in the card's own currency", () => {
    expect(USD_CARD_BRANCH).toMatch(/currency: "USD"/);
    expect(NGN_CARD_BRANCH).toMatch(/currency: "NGN"/);
  });

  it("the NGN card's row is written against THAT card, not the target", () => {
    /*
     * A per-card statement has to reconcile against that card's own balance. Writing the row
     * against the target would leave the debited card showing a balance drop with no
     * explanation, which is exactly what a customer disputes.
     */
    const insert = NGN_CARD_BRANCH.slice(NGN_CARD_BRANCH.indexOf("insert(cardTransactions)"));
    expect(insert).toMatch(/cardId: otherNgnCard\.cardId/);
  });

  it("the NGN card's row names the card the fee was for", () => {
    // Otherwise a naira card shows an unexplained charge for a dollar card's fee.
    expect(NGN_CARD_BRANCH).toMatch(/for card ···\$\{last4\}/);
  });

  it("no wallet ledger row is written when no wallet money moved", () => {
    /*
     * `transactions` is the naira wallet's ledger. A row there for a fee taken off a card would
     * double-count the fee in every naira total and in the customer's transaction list.
     */
    expect(USD_CARD_BRANCH).not.toMatch(/insert\(transactions\)/);
    expect(NGN_CARD_BRANCH).not.toMatch(/insert\(transactions\)/);
  });

  it("the wallet path still writes both its rows", () => {
    // The wallet moved AND the fee belongs on the card's statement, so both are correct here.
    expect(WALLET_BRANCH).toMatch(/insert\(transactions\)/);
    expect(WALLET_BRANCH).toMatch(/insert\(cardTransactions\)/);
  });

  it("sourceAmountNgn is null when no naira was paid, and the figure when it was", () => {
    /*
     * The column means "what the customer paid in naira" — the pair (`amount`,
     * `sourceAmountNgn`) IS the conversion. Writing the naira equivalent on a card-paid fee
     * would assert a wallet debit that never happened.
     */
    expect(USD_CARD_BRANCH).toMatch(/sourceAmountNgn: null/);
    expect(NGN_CARD_BRANCH).toMatch(/sourceAmountNgn: null/);
    expect(WALLET_BRANCH).toMatch(/sourceAmountNgn: feeNgn\.toFixed\(2\)/);
  });

  it("every branch snapshots the rate it used", () => {
    /*
     * Without the snapshot a historical row re-prices itself whenever the operator moves the
     * rate, and "what was this customer charged at in September" becomes unanswerable.
     */
    expect(CHARGE).toMatch(/const fxSnapshot = \{/);
    expect(USD_CARD_BRANCH).toMatch(/\.\.\.fxSnapshot/);
    expect(NGN_CARD_BRANCH).toMatch(/\.\.\.fxSnapshot/);
    expect(WALLET_BRANCH).toMatch(/\.\.\.fxSnapshot/);
  });

  it("the fee is debited as a negative amount on the card ledger", () => {
    expect(USD_CARD_BRANCH).toMatch(/amount: \(-amountUsd\)\.toFixed\(2\)/);
    expect(NGN_CARD_BRANCH).toMatch(/amount: \(-amountNgn\)\.toFixed\(2\)/);
  });
});

describe("an ambiguous source is refused rather than guessed", () => {
  it("the NGN-card branch asserts the target is USD before debiting the other card", () => {
    /*
     * `planFeeCollection` returns `ngn_card` for EITHER an NGN target card or a different NGN
     * card. The cron only bills USD cards, so today it can only mean the latter — but that is an
     * inference about which row to debit, and if NGN cards ever become billable it silently
     * becomes wrong. This fails loudly instead of taking the fee off the wrong card.
     */
    expect(NGN_CARD_BRANCH).toMatch(/CARD_FEE_AMBIGUOUS_SOURCE/);
    const guardAt = NGN_CARD_BRANCH.indexOf("CARD_FEE_AMBIGUOUS_SOURCE");
    const debitAt = NGN_CARD_BRANCH.indexOf("update(virtualCards)");
    expect(debitAt).toBeGreaterThan(guardAt);
  });

  it("the ambiguity error is NOT swallowed as NSF", () => {
    /*
     * Only `CARD_FEE_NSF` maps to an NSF outcome. If the ambiguity error were caught there it
     * would present as a customer who could not pay, and the cron would start freezing cards
     * over a programming error.
     */
    const catchBlock = CHARGE.slice(CHARGE.indexOf("} catch (e: any) {"));
    expect(catchBlock).toMatch(/e\?\.message === "CARD_FEE_NSF"/);
    expect(catchBlock).not.toMatch(/CARD_FEE_AMBIGUOUS_SOURCE/);
    expect(catchBlock).toMatch(/throw e;/);
  });
});

describe("NSF is the waterfall's verdict, and it is diagnosable", () => {
  it("the escalation is gated on the plan finding no source", () => {
    // Gating it on the wallet balance is the original defect restated.
    expect(CHARGE).toMatch(/if \(!decided\.source\) throw new Error\("CARD_FEE_NSF"\)/);
  });

  it("the plan is captured outside the transaction so it survives the rollback", () => {
    /*
     * The NSF throw discards every write. The plan is the only record of what each source held,
     * and losing it is part of how the wallet-only defect stayed invisible: the log said "NSF"
     * and never said the card itself was holding more than the fee.
     */
    const declAt = CHARGE.indexOf("let plan: feeWaterfall.WaterfallPlan | null = null");
    expect(declAt).toBeGreaterThan(-1);
    /*
     * Before `try {`, not merely before `db.transaction`. A declaration on the line above the
     * transaction is still INSIDE the try block, so the catch would see it out of scope — and an
     * earlier version of this assertion compared against `db.transaction` and passed with the
     * declaration moved inside, which made it vacuous. Found by an injected negative control.
     */
    const tryAt = CHARGE.indexOf("      try {");
    expect(tryAt).toBeGreaterThan(-1);
    expect(declAt).toBeLessThan(tryAt);
    expect(CHARGE).toMatch(/return \{ outcome: "nsf" as const, plan \}/);
  });

  it("the cron logs what every source held when it could not collect", () => {
    expect(RUN).toMatch(/Could not collect/);
    expect(RUN).toMatch(/feeWaterfall\.explainPlan\(plan\)/);
  });

  it("a successful charge names the source it came from", () => {
    /*
     * "charged" alone cannot distinguish a fee taken off the card from one taken out of the
     * wallet — and which one it was is the whole difference between this cron working and the
     * incident.
     */
    const chargedLog = RUN.slice(RUN.indexOf('if (outcome === "charged")'));
    expect(chargedLog.slice(0, 600)).toMatch(/explainPlan\(plan\)/);
  });
});

describe("the properties the original fix relied on are still true", () => {
  it("the cycle claim is still conditional, so a cycle cannot be charged twice", () => {
    expect(CHARGE).toMatch(/isNull\(virtualCards\.lastMaintenanceDate\)/);
    expect(CHARGE).toMatch(/lt\(virtualCards\.lastMaintenanceDate, dueAt\)/);
    expect(CHARGE).toMatch(/if \(!claimed\) return "already"/);
  });

  it("the claim happens before any money moves, in the same transaction", () => {
    const claimAt = CHARGE.indexOf("const [claimed]");
    const txAt = CHARGE.indexOf("db.transaction");
    expect(claimAt).toBeGreaterThan(txAt);
    expect(CHARGE.indexOf("update(wallets)")).toBeGreaterThan(claimAt);
    expect(CHARGE.indexOf('decided.source === "usd_card"')).toBeGreaterThan(claimAt);
  });

  it("an NSF freeze is still lifted only when it was an NSF freeze", () => {
    // A card the CUSTOMER froze must stay frozen when their arrears clear.
    expect(CHARGE).toMatch(/restoreFromNsfFreeze \? \{ status: "active" as const \} : \{\}/);
  });
});
