import { describe, it, expect, beforeEach, afterEach } from "vitest";

// @workspace/db throws at import time without this. Set before the dynamic
// import below, matching the convention in fees.test.ts and go-live.test.ts.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  getFxConfig,
  quoteNgnToUsd,
  usdToNgnAtBase,
  quoteUsdToNgn,
  checkFundingLimits,
  validateFxSetting,
  isFxSettingKey,
  FALLBACK_NGN_PER_USD,
  FALLBACK_MARKUP_RATE,
} = await import("../fx.js");

type FxConfig = Awaited<ReturnType<typeof getFxConfig>>;

/**
 * routes.ts as text, for the ordering assertions at the bottom of this file.
 *
 * Read at module scope because top-level await is available here but not inside a
 * `describe` callback.
 */
const fsMod = await import("fs");
const pathMod = await import("path");
const routes = fsMod.readFileSync(
  pathMod.join(__dirname, "..", "..", "routes", "routes.ts"),
  "utf8",
);
const cardAdapterModule = await import("../../card_provider_adapter.js");

/**
 * A stand-in for the Drizzle executor.
 *
 * `getFxConfig` only ever issues one select against card_settings, so a fake that
 * returns rows is enough and keeps these tests free of a database — which matters
 * because the FX arithmetic is the part that must be verifiable in isolation.
 */
function exec(rows: Array<{ key: string; value: string; updatedAt?: Date | null; updatedBy?: string | null }>) {
  return {
    select: () => ({
      from: () => ({
        where: async () =>
          rows.map((r) => ({ updatedAt: null, updatedBy: null, ...r })),
      }),
    }),
  } as any;
}

/** An executor whose query rejects, for the degraded path. */
const brokenExec = {
  select: () => ({ from: () => ({ where: async () => { throw new Error("connection refused"); } }) }),
} as any;

function config(over: Partial<FxConfig> = {}): FxConfig {
  const baseRate = over.baseRate ?? 1650;
  const markupRate = over.markupRate ?? 0.015;
  return {
    baseRate,
    markupRate,
    effectiveRate: over.effectiveRate ?? baseRate * (1 + markupRate),
    isActive: over.isActive ?? true,
    minFundNgn: over.minFundNgn ?? null,
    maxFundNgn: over.maxFundNgn ?? null,
    source: over.source ?? "operator",
    updatedAt: null,
    updatedBy: null,
  };
}

let savedRate: string | undefined;
beforeEach(() => {
  savedRate = process.env.NGN_USD_RATE;
  delete process.env.NGN_USD_RATE;
});
afterEach(() => {
  if (savedRate === undefined) delete process.env.NGN_USD_RATE;
  else process.env.NGN_USD_RATE = savedRate;
});

describe("getFxConfig — the operator's rate, and nothing else", () => {
  it("reads the configured base rate and spread", async () => {
    const c = await getFxConfig(exec([
      { key: "fx_base_rate", value: "1700" },
      { key: "fx_markup_rate", value: "0.02" },
    ]));
    expect(c.baseRate).toBe(1700);
    expect(c.markupRate).toBe(0.02);
    expect(c.effectiveRate).toBeCloseTo(1734, 6);
    expect(c.source).toBe("operator");
  });

  it("reports where the rate came from, so a silent fallback is visible", async () => {
    expect((await getFxConfig(exec([]))).source).toBe("fallback");
    process.env.NGN_USD_RATE = "1600";
    expect((await getFxConfig(exec([]))).source).toBe("env");
  });

  it("falls back rather than refusing to quote when the database is unreachable", async () => {
    // Refusing would take card funding down entirely; `source` is how the
    // operator learns their rate is not being applied.
    const c = await getFxConfig(brokenExec);
    expect(c.baseRate).toBe(FALLBACK_NGN_PER_USD);
    expect(c.source).toBe("fallback");
  });

  it("ignores a non-numeric or zero rate instead of quoting at NaN", async () => {
    for (const bad of ["abc", "0", "-1650", ""]) {
      const c = await getFxConfig(exec([{ key: "fx_base_rate", value: bad }]));
      expect(c.baseRate).toBe(FALLBACK_NGN_PER_USD);
    }
  });

  it("accepts a zero spread — passing the wholesale rate through is a real choice", async () => {
    const c = await getFxConfig(exec([
      { key: "fx_base_rate", value: "1650" },
      { key: "fx_markup_rate", value: "0" },
    ]));
    expect(c.markupRate).toBe(0);
    expect(c.effectiveRate).toBe(1650);
  });

  it("refuses a negative spread, which would pay customers to convert", async () => {
    const c = await getFxConfig(exec([{ key: "fx_markup_rate", value: "-0.05" }]));
    expect(c.markupRate).toBe(FALLBACK_MARKUP_RATE);
  });

  it("treats an absent active flag as active, so existing deployments keep working", async () => {
    expect((await getFxConfig(exec([]))).isActive).toBe(true);
  });

  it.each([["false", false], ["0", false], ["true", true], ["TRUE", true]])(
    "reads fx_is_active=%s as %s",
    async (value, expected) => {
      const c = await getFxConfig(exec([{ key: "fx_is_active", value: value as string }]));
      expect(c.isActive).toBe(expected);
    },
  );

  it("reads optional funding limits, treating absent as unlimited", async () => {
    const none = await getFxConfig(exec([]));
    expect(none.minFundNgn).toBeNull();
    expect(none.maxFundNgn).toBeNull();
    const set = await getFxConfig(exec([
      { key: "fx_min_fund_ngn", value: "500" },
      { key: "fx_max_fund_ngn", value: "1000000" },
    ]));
    expect(set.minFundNgn).toBe(500);
    expect(set.maxFundNgn).toBe(1_000_000);
  });

  it("surfaces who last changed the rate and when", async () => {
    const when = new Date("2026-08-15T10:00:00Z");
    const c = await getFxConfig(exec([
      { key: "fx_base_rate", value: "1650", updatedAt: when, updatedBy: "admin_123" },
    ]));
    expect(c.updatedAt).toEqual(when);
    expect(c.updatedBy).toBe("admin_123");
  });
});

describe("quoteNgnToUsd", () => {
  it("converts at the effective rate, not the wholesale rate", () => {
    const q = quoteNgnToUsd(config({ baseRate: 1650, markupRate: 0.015 }), 5000);
    // 5000 / 1674.75 = 2.9855... → 2.99
    expect(q.effectiveRate).toBeCloseTo(1674.75, 6);
    expect(q.amountUsd).toBe(2.99);
  });

  it("produces the figures the brief specifies, at the brief's rate", () => {
    // ₦1,650 = $1 with no spread, so the arithmetic is checkable by eye.
    const c = config({ baseRate: 1650, markupRate: 0 });
    expect(quoteNgnToUsd(c, 2000).amountUsd).toBe(1.21);
    expect(quoteNgnToUsd(c, 3000).amountUsd).toBe(1.82);
    expect(quoteNgnToUsd(c, 5000).amountUsd).toBe(3.03);
    expect(quoteNgnToUsd(c, 10000).amountUsd).toBe(6.06);
  });

  it("computes the spread in NAIRA, not dollars", () => {
    /*
     * The bug this pins: the old formula was `amountNgn × markup / effectiveRate`,
     * which is a USD figure, and it was written to platform_revenue.amount
     * alongside naira rows. A ₦5,000 conversion earning ₦66.50 was booked as
     * ₦0.04 — FX income under-reported by roughly the exchange rate itself.
     */
    const q = quoteNgnToUsd(config({ baseRate: 1650, markupRate: 0.015 }), 5000);
    // Customer paid 5000; the $2.99 credited costs 2.99 × 1650 = 4933.50 wholesale.
    expect(q.fxSpreadNgn).toBeCloseTo(66.5, 2);
    // Sanity: the old USD-denominated figure was ~0.045, so any regression to it
    // would be off by three orders of magnitude.
    expect(q.fxSpreadNgn).toBeGreaterThan(10);
  });

  it("earns nothing when the operator sets no spread", () => {
    const q = quoteNgnToUsd(config({ baseRate: 1650, markupRate: 0 }), 5000);
    // 3.03 × 1650 = 4999.50, so the 50 kobo is pure rounding, not margin.
    expect(Math.abs(q.fxSpreadNgn)).toBeLessThan(1);
  });

  it("carries the rate components through, for the ledger snapshot", () => {
    const q = quoteNgnToUsd(config({ baseRate: 1700, markupRate: 0.02 }), 10000);
    expect(q.baseRate).toBe(1700);
    expect(q.markupRate).toBe(0.02);
    expect(q.effectiveRate).toBeCloseTo(1734, 6);
  });

  it("rounds USD to cents, because a card balance has no third decimal", () => {
    const q = quoteNgnToUsd(config({ baseRate: 1650, markupRate: 0.015 }), 1234);
    expect(q.amountUsd).toBe(parseFloat(q.amountUsd.toFixed(2)));
  });
});

describe("usdToNgnAtBase — no spread on the way out", () => {
  it("converts at the wholesale rate, so a round trip is not double-charged", () => {
    const c = config({ baseRate: 1650, markupRate: 0.015 });
    expect(usdToNgnAtBase(c, 3)).toBe(4950);
    // Deliberately NOT the effective rate: charging the spread on withdrawal too
    // would take it twice on money that never left the platform.
    expect(usdToNgnAtBase(c, 3)).not.toBeCloseTo(3 * c.effectiveRate, 2);
  });
});

describe("checkFundingLimits", () => {
  it("refuses when the operator has paused conversions", () => {
    const r = checkFundingLimits(config({ isActive: false }), 5000, 2.99);
    expect(r.ok).toBe(false);
    expect(r.code).toBe("FX_DISABLED");
  });

  it("enforces the minimum and names it, so the customer can act", () => {
    const r = checkFundingLimits(config({ minFundNgn: 1000 }), 500, 0.3);
    expect(r.ok).toBe(false);
    expect(r.code).toBe("BELOW_MINIMUM");
    expect(r.message).toMatch(/1,000/);
  });

  it("enforces the maximum", () => {
    const r = checkFundingLimits(config({ maxFundNgn: 100000 }), 200000, 119);
    expect(r.code).toBe("ABOVE_MAXIMUM");
    expect(r.message).toMatch(/100,000/);
  });

  it("refuses an amount too small to buy a cent", () => {
    /*
     * Without this the customer is debited naira and credited $0.00: the money
     * leaves the wallet and arrives nowhere, and every figure in the ledger is
     * internally consistent, so nothing looks wrong.
     */
    const c = config({ baseRate: 1650, markupRate: 0.015 });
    const q = quoteNgnToUsd(c, 5);
    expect(q.amountUsd).toBe(0);
    const r = checkFundingLimits(c, 5, q.amountUsd);
    expect(r.ok).toBe(false);
    expect(r.code).toBe("ZERO_USD");
  });

  it("allows an ordinary amount when nothing is configured", () => {
    expect(checkFundingLimits(config(), 5000, 2.99).ok).toBe(true);
  });
});

describe("validateFxSetting — the rate is the price of money", () => {
  it("accepts a sane rate and spread", () => {
    expect(validateFxSetting("fx_base_rate", "1650").ok).toBe(true);
    expect(validateFxSetting("fx_markup_rate", "0.015").ok).toBe(true);
  });

  it("rejects a non-numeric rate instead of letting parseFloat rescue it later", () => {
    /*
     * The route used to write String(value) unvalidated. `fx_base_rate = "abc"`
     * was saved, displayed back to the operator as saved, and every reader's
     * parseFloat fallback then quietly converted customers at 1650 — a rate
     * nobody had chosen, with no error anywhere.
     */
    const r = validateFxSetting("fx_base_rate", "abc");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/must be a number/);
  });

  it("catches a slipped decimal point in the rate", () => {
    for (const bad of ["16.5", "165000"]) {
      const r = validateFxSetting("fx_base_rate", bad);
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/slipped decimal/);
    }
  });

  it("catches a spread typed as a percentage", () => {
    // `15` meaning 15% is a 1500% spread. Nothing previously said so.
    const r = validateFxSetting("fx_markup_rate", "15");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/FRACTION, not a percentage/);
    expect(r.error).toMatch(/1500%/);
  });

  it("rejects a negative spread", () => {
    expect(validateFxSetting("fx_markup_rate", "-0.01").ok).toBe(false);
  });

  it("accepts a zero spread", () => {
    expect(validateFxSetting("fx_markup_rate", "0").ok).toBe(true);
  });

  it("requires the active flag to be a boolean string", () => {
    expect(validateFxSetting("fx_is_active", "true").ok).toBe(true);
    expect(validateFxSetting("fx_is_active", "false").ok).toBe(true);
    expect(validateFxSetting("fx_is_active", "yes").ok).toBe(false);
  });

  it("rejects an empty value for any key", () => {
    expect(validateFxSetting("fx_base_rate", "").ok).toBe(false);
    expect(validateFxSetting("fx_base_rate", "   ").ok).toBe(false);
    expect(validateFxSetting("fx_base_rate", null).ok).toBe(false);
  });

  it("requires positive funding limits", () => {
    expect(validateFxSetting("fx_min_fund_ngn", "500").ok).toBe(true);
    expect(validateFxSetting("fx_max_fund_ngn", "-5").ok).toBe(false);
  });

  it("does not block non-FX card settings it does not own", () => {
    // card_creation_fee_ngn and friends go through the same route.
    expect(validateFxSetting("is_card_system_enabled", "true").ok).toBe(true);
    expect(isFxSettingKey("is_card_system_enabled")).toBe(false);
    expect(isFxSettingKey("fx_base_rate")).toBe(true);
  });
});

describe("the client preview must agree with the server", () => {
  it("reproduces the server figure from the unrounded effective rate", () => {
    /*
     * The web app computes its preview locally so it updates per keystroke. It is
     * given `effectiveRate` at full precision and must apply the same 2dp
     * rounding. Rounding the RATE first is the mistake this guards: it disagrees
     * by a cent on some amounts, and a preview that disagrees with the charge is
     * worse than no preview.
     */
    const c = config({ baseRate: 1650, markupRate: 0.0175 }); // 1678.875 — not 2dp clean
    for (const amt of [2000, 3000, 5000, 7777, 10000, 20000, 123456]) {
      const server = quoteNgnToUsd(c, amt).amountUsd;
      const clientFromFullPrecision = parseFloat((amt / c.effectiveRate).toFixed(2));
      expect(clientFromFullPrecision).toBe(server);
    }
  });

  it("would short the customer a cent if the client rounded the rate first", () => {
    /*
     * Concrete evidence that returning the rate at 2dp is not good enough.
     *
     * At ₦1,650 base with a 1.75% spread the effective rate is 1678.875. Rounded
     * for display it is 1678.88, and ₦4,491 then previews as $2.67 while the
     * server credits $2.68. The customer is shown one number and given another —
     * in their favour here, against them for a different rate — and either way the
     * receipt disagrees with the screen.
     *
     * These amounts are not cherry-picked to pass; they are the first five found
     * by scanning ₦100–₦500,000.
     */
    const c = config({ baseRate: 1650, markupRate: 0.0175 });
    const displayRate = parseFloat(c.effectiveRate.toFixed(2));
    expect(displayRate).toBe(1678.88);

    for (const [amount, server, naiveClient] of [
      [4491, 2.68, 2.67],
      [5683, 3.39, 3.38],
      [6875, 4.1, 4.09],
    ] as const) {
      expect(quoteNgnToUsd(c, amount).amountUsd).toBe(server);
      expect(parseFloat((amount / displayRate).toFixed(2))).toBe(naiveClient);
      // Full precision agrees; the rounded rate does not.
      expect(parseFloat((amount / c.effectiveRate).toFixed(2))).toBe(server);
    }
  });
});


/*
 * ORDER OF OPERATIONS, asserted against the source.
 *
 * The bug being pinned lost real money: `fundCardUsd` computed the conversion AND
 * called the issuer in one function, so the issuer was funded before the wallet was
 * debited. A customer with an insufficient balance got a card carrying spendable
 * USD and was never charged — `debitWallet` threw, the request 400'd, and
 * PulsePay's own books recorded nothing at all.
 *
 * A source assertion rather than a route test because the route needs the whole
 * middleware chain, a database and a provider to exercise, and what matters here
 * is a single ordering invariant. This is the same technique go-live.test.ts uses
 * to keep a hardcoded sandbox host out of the money path.
 */
describe("USD card funding takes the money before it funds the card", () => {
  it("debits the wallet before calling the issuer", () => {
    const debitIdx = routes.indexOf("Fund USD card ···${last4Usd}");
    const issuerIdx = routes.indexOf("cardAdapter.fundCardUsdAtIssuer");
    expect(debitIdx, "the USD wallet debit must exist").toBeGreaterThan(-1);
    expect(issuerIdx, "the issuer funding call must exist").toBeGreaterThan(-1);
    expect(debitIdx, "the wallet debit must come BEFORE the issuer call").toBeLessThan(issuerIdx);
  });

  it("refunds the customer when the issuer refuses after we have taken the money", () => {
    // Window widened from 2500: the indeterminate guard asserted below now sits between the
    // issuer call and the refund, which is the whole point of it.
    const issuerIdx = routes.indexOf("cardAdapter.fundCardUsdAtIssuer");
    const after = routes.slice(issuerIdx, issuerIdx + 6000);
    expect(after).toMatch(/creditWallet/);
    expect(after).toMatch(/ISSUER_REFUSED/);
    // And the case where the refund ITSELF fails is reported distinctly, because
    // that is the only branch that leaves a customer out of pocket.
    expect(after).toMatch(/FUNDING_FAILED_REFUND_FAILED/);
  });

  it("refunds ONLY a definite failure, never an unknown outcome", () => {
    /*
     * Swerv confirmed on 2026-09-01 that funding settles in its own response. That makes the
     * refund the dangerous direction: refunding a funding they actually applied leaves the card
     * funded at the issuer AND the naira returned, so PulsePay has bought the customer's dollars.
     *
     * A timeout, a 5xx, a `PENDING` or an unrecognised status therefore must NOT refund. The
     * guard has to come BEFORE the refund, or the refund is unconditional and this whole
     * distinction is decorative — which is why the position is asserted and not just the presence.
     */
    const issuerIdx = routes.indexOf("cardAdapter.fundCardUsdAtIssuer");
    const guardIdx = routes.indexOf("fundingDefinitelyFailed(issuerErr)", issuerIdx);
    const refundIdx = routes.indexOf("creditWallet", issuerIdx);
    expect(guardIdx, "the indeterminate guard must exist").toBeGreaterThan(-1);
    expect(refundIdx, "the refund must exist").toBeGreaterThan(-1);
    expect(guardIdx, "the guard must come BEFORE the refund").toBeLessThan(refundIdx);

    // The unknown branch keeps the debit, says so, and escalates rather than deciding.
    const guard = routes.slice(guardIdx, refundIdx);
    expect(guard).toMatch(/FUNDING_CONFIRMING/);
    expect(guard).toMatch(/card_funding_indeterminate/);
    // It must not quietly refund on the way past.
    expect(guard).not.toMatch(/creditWallet/);
  });

  it("stores the issuer's transaction id on the funding row, so the webhook cannot double-credit", () => {
    /*
     * The `card.transaction` / `category: FUNDING` webhook adjusts `virtual_cards.balance` by a
     * RELATIVE delta and arrives after the synchronous credit. Without a correlation key on the
     * row the route writes, the same dollars are added twice.
     */
    const insertIdx = routes.indexOf("description: `Fund from ₦");
    expect(insertIdx).toBeGreaterThan(-1);
    const row = routes.slice(insertIdx, insertIdx + 1600);
    expect(row).toMatch(/providerRef: fundingReceipt\.providerTransactionId/);
  });

  it("no longer exposes a function that converts and funds in one step", () => {
    // Keeping `fundCardUsd` around would let the ordering bug be reintroduced by
    // anyone who called the convenient-looking helper.
    expect("fundCardUsd" in cardAdapterModule).toBe(false);
    expect(typeof (cardAdapterModule as any).fundCardUsdAtIssuer).toBe("function");
  });

  it("records FX revenue from the naira spread, not the old USD figure", () => {
    const revenueIdx = routes.indexOf('recordRevenue(\n        "fx_spread"');
    expect(revenueIdx).toBeGreaterThan(-1);
    const call = routes.slice(revenueIdx, revenueIdx + 400);
    expect(call).toMatch(/quote\.fxSpreadNgn/);
    // The old expression must be gone entirely.
    expect(routes).not.toMatch(/fxProfit/);
  });

  it("persists the rate on the ledger row so history cannot be restated", () => {
    for (const field of ["sourceAmountNgn", "fxRate", "fxBaseRate", "fxMarkupRate", "fxSpreadNgn"]) {
      expect(routes, `${field} must be written on the funding ledger row`).toMatch(
        new RegExp(`${field}:\\s*quote\\.`),
      );
    }
  });

  it("has exactly one reader of the FX rate left", () => {
    /*
     * There were four: cards/fees.ts, card funding, card withdrawal, and the
     * reversal route's hardcoded 1650. An operator who changed the rate in the
     * admin panel changed three of them, and reversals kept using 1650 forever.
     *
     * Comments are stripped before asserting — the settings keys are still
     * NAMED in the docblock that explains why this route validates them, and
     * that prose is worth keeping. What must not come back is a read.
     */
    const codeOnly = routes
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((l) => l.split("//")[0])
      .join("\n");

    expect(codeOnly, "routes.ts must not read the FX settings directly").not.toMatch(/fx_base_rate/);
    expect(codeOnly, "routes.ts must not read the FX markup directly").not.toMatch(/fx_markup_rate/);
    // No rate arithmetic against a literal, in either operand order.
    expect(codeOnly).not.toMatch(/\*\s*1650/);
    expect(codeOnly).not.toMatch(/1650\s*\*/);
    // The rate is obtained through the one authority.
    expect(codeOnly).toMatch(/cardFx\.getFxConfig/);
  });
});


/**
 * USD → NGN, the withdrawal direction.
 *
 * The pricing rules require that BOTH directions use the admin-configured rate and the
 * admin-configured conversion fee. Withdrawal previously used the wholesale rate with no
 * fee at all, so these tests pin a deliberate behaviour change as well as the arithmetic.
 */
describe("quoteUsdToNgn", () => {
  const config = (baseRate: number, markupRate: number) => ({
    baseRate,
    markupRate,
    effectiveRate: baseRate * (1 + markupRate),
    isActive: true,
    minFundNgn: null,
    maxFundNgn: null,
    source: "operator" as const,
    updatedAt: null,
    updatedBy: null,
  });

  it("converts at the configured rate, then deducts the configured fee", () => {
    // The worked example from the pricing rules: $10 at ₦1,700 is ₦17,000 gross, and
    // the configured fee comes off that.
    const q = quoteUsdToNgn(config(1700, 0.015), 10);
    expect(q.grossNgn).toBe(17_000);
    expect(q.feeNgn).toBe(255);
    expect(q.amountNgn).toBe(16_745);
  });

  it("shows the fee separately rather than hiding it in the rate", () => {
    // Folding the fee into the rate would mean the customer could not be shown what
    // they were charged, and the naira it earned could not be reconciled against the
    // conversion that produced it.
    const q = quoteUsdToNgn(config(1650, 0.015), 3);
    expect(q.grossNgn).toBe(4_950);
    expect(q.feeNgn).toBe(74.25);
    expect(q.amountNgn).toBe(4_875.75);
    expect(q.grossNgn - q.feeNgn).toBeCloseTo(q.amountNgn, 2);
  });

  it("reports the rate the customer actually received", () => {
    const q = quoteUsdToNgn(config(1700, 0.015), 10);
    // Below the headline rate, because the fee has been taken off.
    expect(q.effectiveRate).toBeLessThan(1700);
    expect(q.effectiveRate).toBeCloseTo(q.amountNgn / q.amountUsd, 4);
  });

  it("charges nothing extra when the configured markup is zero", () => {
    const q = quoteUsdToNgn(config(1700, 0), 10);
    expect(q.feeNgn).toBe(0);
    expect(q.amountNgn).toBe(17_000);
    expect(q.effectiveRate).toBe(1700);
  });

  it("follows the operator's rate, with no second rate anywhere", () => {
    // The admin panel is the only place a rate is set. Changing it changes both
    // directions, and nothing else can override it.
    expect(quoteUsdToNgn(config(1500, 0), 10).amountNgn).toBe(15_000);
    expect(quoteUsdToNgn(config(2000, 0), 10).amountNgn).toBe(20_000);
  });

  it("never returns a negative amount, however the markup is misconfigured", () => {
    // A markup above 100% is a configuration error. The safe reading is "no proceeds",
    // not "the customer owes us money".
    const q = quoteUsdToNgn(config(1700, 2), 10);
    expect(q.amountNgn).toBe(0);
    expect(q.amountNgn).toBeGreaterThanOrEqual(0);
  });

  it("handles a zero amount without dividing by zero", () => {
    const q = quoteUsdToNgn(config(1700, 0.015), 0);
    expect(q.amountNgn).toBe(0);
    expect(Number.isFinite(q.effectiveRate)).toBe(true);
  });

  it("rounds to whole kobo in both the fee and the proceeds", () => {
    const q = quoteUsdToNgn(config(1663.33, 0.0175), 7.77);
    for (const value of [q.grossNgn, q.feeNgn, q.amountNgn]) {
      expect(Number(value.toFixed(2))).toBe(value);
    }
  });
});

describe("usdToNgnAtBase stays fee-free, for reversals", () => {
  it("returns the wholesale figure, unlike the customer-facing quote", () => {
    // A reversal must undo a conversion at the rate it originally happened at. Applying
    // the current fee to a reversal would make it a small unintended FX trade — the
    // exact defect the fx snapshot columns were added to prevent.
    const config = {
      baseRate: 1700,
      markupRate: 0.015,
      effectiveRate: 1700 * 1.015,
      isActive: true,
      minFundNgn: null,
      maxFundNgn: null,
      source: "operator" as const,
      updatedAt: null,
      updatedBy: null,
    };
    expect(usdToNgnAtBase(config, 10)).toBe(17_000);
    expect(quoteUsdToNgn(config, 10).amountNgn).toBeLessThan(usdToNgnAtBase(config, 10));
  });
});
