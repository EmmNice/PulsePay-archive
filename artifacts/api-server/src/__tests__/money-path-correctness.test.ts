/**
 * Money-path correctness findings from the audit sweep.
 *
 * 1. A card withdrawal's UNIT was chosen by the field name the client picked.
 *    The route reads `req.body.amountUsd ?? req.body.amountNgn ?? req.body.amount`
 *    and passes the number on; `withdrawFromCard` then debits it against the card's
 *    balance in the CARD's currency. So `{ "amountNgn": 50 }` sent to a USD card
 *    debited fifty DOLLARS and credited the wallet about ₦82,000 for a request
 *    that said fifty naira. Nothing checked the field against the card.
 *
 * 2. Money arithmetic in floating point where an exact kobo helper already
 *    existed and was already used a few lines away — the electricity and cable
 *    totals, the external transfer total, and the inbound webhook fee. Each of
 *    those figures is also recorded separately elsewhere (the revenue row, the
 *    refund amount, `bank_transfers.fee`), so a float landing a kobo out means two
 *    records of one transaction that do not reconcile.
 *
 * 3. Airtime, data and cable emailed "Successful" on a vend that was still
 *    PENDING. Electricity had been fixed for this and guards on `providerStatus`;
 *    the other three did not, so a customer was told a still-in-flight purchase had
 *    completed — which drives duplicate purchases and disputes.
 *
 * 4. A vault deposit consumed the daily spend allowance but was never checked
 *    against it. Saving into your own vault does not move money anywhere, so
 *    counting it quietly shrank the headroom available for real payments while the
 *    deposit itself could be any size.
 *
 * 5. `POST /api/subscriptions` was the only wallet debit with no rate limit, no
 *    lockout check, no KYC/compliance limit and no fraud scoring.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { toKobo, koboToNumber, addKobo, subKobo } = await import("../money.js");
const { PLATFORM_FEE_TYPES, INTERNAL_MOVEMENT_TYPES } = await import("../limits.js");

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const routes = read("routes/routes.ts");
const withdrawal = read("cards/withdrawal.ts");
const webhook = read("webhooks/handleInboundWebhook.ts");

describe("a card withdrawal cannot be denominated by accident", () => {
  it("carries the currency the caller named", () => {
    const decl = routes.slice(
      routes.indexOf('app.post("/api/cards/:cardId/withdraw"'),
      routes.indexOf('app.post("/api/cards/:cardId/withdraw"') + 2600,
    );
    expect(decl).toContain("req.body.amountUsd !== undefined");
    expect(decl).toContain("req.body.amountNgn !== undefined");
    expect(decl).toContain("declaredCurrency");
  });

  it("refuses a mismatch instead of guessing", () => {
    expect(withdrawal).toContain("declaredCurrency && declaredCurrency !== currency");
    expect(withdrawal).toContain('code: "CURRENCY_MISMATCH"');
  });

  it("answers the caller with the card's actual currency", () => {
    expect(routes).toContain('case "CURRENCY_MISMATCH":');
    expect(routes).toContain("cardCurrency: result.failure.cardCurrency");
  });

  it("still accepts a bare amount, read as the card's currency", () => {
    // Backwards compatible: only a currency-specific field asserts a unit.
    expect(routes).toContain("req.body.amountUsd ?? req.body.amountNgn ?? req.body.amount");
    expect(withdrawal).toContain("declaredCurrency?:");
  });

  it("rejects a non-finite amount before it reaches the debit", () => {
    const at = routes.indexOf('app.post("/api/cards/:cardId/withdraw"');
    expect(routes.slice(at, at + 2600)).toContain("!Number.isFinite(amount)");
  });
});

describe("totals are summed in integer kobo", () => {
  it("the utility totals no longer add floats", () => {
    expect(routes).not.toContain("parseFloat((amount + elecConvFee).toFixed(2))");
    expect(routes).not.toContain("parseFloat((amount + cableConvFee).toFixed(2))");
    expect(routes).toContain("koboToNumber(addKobo(toKobo(amount), toKobo(elecConvFee)))");
    expect(routes).toContain("koboToNumber(addKobo(toKobo(amount), toKobo(cableConvFee)))");
  });

  it("the external transfer total no longer adds floats", () => {
    expect(routes).not.toContain("total = parsed + TRANSFER_FEE;");
    expect(routes).toContain("koboToNumber(addKobo(toKobo(parsed), toKobo(TRANSFER_FEE)))");
  });

  it("the inbound webhook fee is netted in kobo", () => {
    expect(webhook).not.toContain("parseFloat((amount - inboundFee).toFixed(2))");
    expect(webhook).toContain("koboToNumber(subKobo(toKobo(amount), toKobo(inboundFee)))");
  });

  it("gets an answer floats get wrong", () => {
    // The classic case: 0.1 + 0.2 is 0.30000000000000004, and a fee structure that
    // lands on values like these is not exotic.
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(koboToNumber(addKobo(toKobo(0.1), toKobo(0.2)))).toBe(0.3);

    // And a subtraction that drifts.
    expect(parseFloat((1000.1 - 0.3).toFixed(2))).toBe(999.8);
    expect(koboToNumber(subKobo(toKobo("1000.10"), toKobo("0.30")))).toBe(999.8);
  });

  it("keeps every kobo across a long chain, where floats compound", () => {
    let float = 0;
    let exact = 0;
    for (let i = 0; i < 1000; i++) {
      float += 0.07;
      exact = addKobo(exact, toKobo(0.07));
    }
    expect(koboToNumber(exact)).toBe(70);
    expect(float).not.toBe(70);
  });
});

describe("a pending vend is not reported as successful", () => {
  it("guards the email on providerStatus for all four bill routes", () => {
    const guards = routes.match(/if \(u\?\.email && providerStatus === "delivered"\) \{/g) ?? [];
    // airtime, data, electricity, cable.
    expect(guards).toHaveLength(4);
  });

  it("has no unguarded bill email left", () => {
    // Every `providerStatus` computation in the bill routes must be followed by a
    // guarded email, not a bare `if (u?.email)`.
    for (const marker of ["📶 Data Purchase", "⚡ Airtime", "📺 Cable TV", "⚡ Electricity"]) {
      const at = routes.indexOf(marker);
      if (at === -1) continue;
      const before = routes.slice(Math.max(0, at - 400), at);
      expect(before, marker).toContain('providerStatus === "delivered"');
    }
  });
});

describe("the daily allowance measures money that actually leaves", () => {
  it("excludes a deposit into the customer's own vault", () => {
    expect(INTERNAL_MOVEMENT_TYPES).toContain("vault_deposit");
  });

  it("still counts card funding, which leaves our view", () => {
    expect(INTERNAL_MOVEMENT_TYPES).not.toContain("card_funding");
    expect(PLATFORM_FEE_TYPES).not.toContain("card_funding");
  });

  it("keeps the platform fees excluded too, for a different reason", () => {
    // Fees we levy should not eat the customer's allowance.
    expect(PLATFORM_FEE_TYPES).toContain("vault_break_penalty");
    expect(PLATFORM_FEE_TYPES).toContain("card_maintenance_fee");
  });

  it("applies both exclusion lists in the scope predicate", () => {
    const limits = read("limits.ts");
    expect(limits).toContain("notInArray(transactions.type, [...PLATFORM_FEE_TYPES, ...INTERNAL_MOVEMENT_TYPES])");
  });
});

describe("every wallet debit route is behind the same guards", () => {
  const debitRoutes = [
    'idempotent("bill.airtime"',
    'idempotent("bill.data"',
    'idempotent("bill.electricity"',
    'idempotent("bill.cable"',
    'app.post("/api/vault/:id/deposit"',
    "app.post(api.subscriptions.create.path",
  ];

  it("rate-limits all of them", () => {
    for (const marker of debitRoutes) {
      const decl = routes.split("\n").find((l) => l.includes(marker));
      expect(decl, marker).toBeTruthy();
      expect(decl, `${marker} has no financialLimiter`).toContain("financialLimiter");
    }
  });

  it("subscribes the subscription route to the limit and fraud checks it had none of", () => {
    const decl = routes.split("\n").find((l) => l.includes("app.post(api.subscriptions.create.path"))!;
    expect(decl).toContain("requireNoLockout");
    expect(decl).toContain("enforceKycLimits");
    expect(decl).toContain("enforceComplianceLimits");
    expect(decl).toContain('enforceFraudControls("wallet.subscription")');
  });
});
