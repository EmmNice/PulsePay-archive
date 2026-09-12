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
  assertQuotable,
  FxNotConfiguredError,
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
const fundingIdentityHelper = fsMod.readFileSync(
  pathMod.join(__dirname, "..", "fundingTransactionIdentity.ts"),
  "utf8",
);
const fundingIdentityMigration = fsMod.readFileSync(
  pathMod.join(__dirname, "..", "..", "cardTransactionIdentityMigration.ts"),
  "utf8",
);
const fundingIdentityMigrationCli = fsMod.readFileSync(
  pathMod.join(__dirname, "..", "..", "migrate_card_transaction_identity.ts"),
  "utf8",
);
const transactionActivity = fsMod.readFileSync(
  pathMod.join(__dirname, "..", "transactionActivity.ts"),
  "utf8",
);
const { isCompatibleCardTransactionIdentityIndex } = await import(
  "../../cardTransactionIdentityMigration.js"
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
  /*
   * The outbound pair DEFAULTS TO THE INBOUND ONE here, exactly as `getFxConfig` does.
   *
   * That is what keeps every pre-existing assertion in this file meaningful: a test written when
   * one rate served both directions still describes a deployment where they are equal, which is
   * the shipped default. A helper that defaulted these to some other number would have quietly
   * rewritten what dozens of existing tests were asserting.
   */
  const withdrawalBaseRate = over.withdrawalBaseRate ?? baseRate;
  const withdrawalMarkupRate = over.withdrawalMarkupRate ?? markupRate;
  return {
    baseRate,
    markupRate,
    effectiveRate: over.effectiveRate ?? baseRate * (1 + markupRate),
    isActive: over.isActive ?? true,
    minFundNgn: over.minFundNgn ?? null,
    maxFundNgn: over.maxFundNgn ?? null,
    source: over.source ?? "operator",
    /*
     * Null by default, so every pre-existing assertion in this file continues to describe a
     * CONFIGURED deployment — which is what they were all written about. The unconfigured case is
     * exercised explicitly, by tests that set it.
     */
    configError: over.configError ?? null,
    updatedAt: null,
    updatedBy: null,
    withdrawalBaseRate,
    withdrawalMarkupRate,
    withdrawalRateSource:
      over.withdrawalRateSource ??
      (over.withdrawalBaseRate !== undefined || over.withdrawalMarkupRate !== undefined
        ? "operator"
        : "inherited"),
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

  it("reports where the rate came from, and reports its ABSENCE as absence", async () => {
    // `"fallback"` used to be reported here for a rate that was nonetheless being charged.
    expect((await getFxConfig(exec([]))).source).toBe("unconfigured");
    process.env.NGN_USD_RATE = "1600";
    expect((await getFxConfig(exec([]))).source).toBe("env");
  });

  /**
   * ── NO FALLBACK RATE, IN ANY DIRECTION ──────────────────────────────────────
   *
   * These assertions used to require the OPPOSITE: that an unreadable database and an invalid rate
   * both resolved to `FALLBACK_NGN_PER_USD` (1650), on the reasoning that refusing to quote would
   * take card funding down.
   *
   * That reasoning weighed the wrong two outcomes against each other. In production both operator
   * rows are set (`fx_base_rate = 1500`), so the constant was never reached — and if it ever had
   * been, every conversion would have been priced 10% above the configured rate, in PulsePay's
   * favour, with nothing on any screen saying so. Refusing to convert is fixed by one admin edit;
   * silently overcharging customers is discovered by a customer.
   */
  it("refuses to quote rather than inventing a rate when the database is unreachable", async () => {
    const c = await getFxConfig(brokenExec);
    expect(c.source).toBe("unconfigured");
    expect(c.configError).toMatch(/could not be read/);
    expect(Number.isNaN(c.baseRate)).toBe(true);
    // And the one flag every caller already checks is forced closed.
    expect(c.isActive).toBe(false);
    expect(() => assertQuotable(c)).toThrow(FxNotConfiguredError);
  });

  it("refuses a non-numeric, zero or negative rate instead of substituting one", async () => {
    for (const bad of ["abc", "0", "-1650", ""]) {
      const c = await getFxConfig(exec([{ key: "fx_base_rate", value: bad }, { key: "fx_markup_rate", value: "0.015" }]));
      expect(c.source, `rate "${bad}" was accepted`).toBe("unconfigured");
      expect(c.configError).toMatch(/fx_base_rate/);
      expect(c.isActive).toBe(false);
    }
  });

  it("charges NO spread when none is configured, rather than inventing 1.5%", async () => {
    /*
     * An absent `fx_markup_rate` used to become 0.015 — a spread charged to customers that no
     * operator had set. It now resolves to zero: the conversion still happens, at the wholesale
     * rate, and PulsePay simply earns nothing on it.
     *
     * The direction matters. This error forgoes our own margin, which shows up immediately in the
     * fx_spread revenue figures. The old behaviour overcharged the customer, which shows up when a
     * customer complains.
     */
    const c = await getFxConfig(exec([{ key: "fx_base_rate", value: "1500" }]));
    expect(c.configError).toBeNull();
    expect(c.markupRate).toBe(0);
    expect(c.effectiveRate).toBe(1500);
    expect(c.isActive).toBe(true);
  });

  it("still refuses a negative spread rather than treating it as zero", async () => {
    /*
     * Zero and negative are different: zero is a choice, negative is a typo that would pay
     * customers to convert. It falls to the same zero as absent, which is the safe reading — but
     * it must not be honoured as written.
     */
    const c = await getFxConfig(exec([
      { key: "fx_base_rate", value: "1500" },
      { key: "fx_markup_rate", value: "-0.05" },
    ]));
    expect(c.markupRate).toBe(0);
    expect(c.effectiveRate).toBe(1500);
  });

  it("refuses entirely when the BASE rate is missing, because there is no conversion to make", async () => {
    const c = await getFxConfig(exec([{ key: "fx_markup_rate", value: "0.015" }]));
    expect(c.configError).toMatch(/fx_base_rate/);
    expect(c.isActive).toBe(false);
    expect(Number.isNaN(c.baseRate)).toBe(true);
  });

  it("makes quoting IMPOSSIBLE, not merely discouraged, when unconfigured", async () => {
    /*
     * The guard is inside both quote functions rather than left to callers. There are four callers
     * — the funding route, withdrawal, the quote endpoint and the reversal path — and a guard that
     * lives in the caller protects only the ones that remember it.
     */
    const c = await getFxConfig(exec([]));
    expect(() => quoteNgnToUsd(c, 10_000)).toThrow(FxNotConfiguredError);
    expect(() => quoteUsdToNgn(c, 10)).toThrow(FxNotConfiguredError);
  });

  it("still quotes normally once the operator has configured both keys", async () => {
    const c = await getFxConfig(
      exec([{ key: "fx_base_rate", value: "1500" }, { key: "fx_markup_rate", value: "0.015" }]),
    );
    expect(c.configError).toBeNull();
    expect(c.source).toBe("operator");
    expect(c.effectiveRate).toBeCloseTo(1522.5, 4);
    expect(() => quoteNgnToUsd(c, 10_000)).not.toThrow();
  });

  it("accepts a zero spread — passing the wholesale rate through is a real choice", async () => {
    const c = await getFxConfig(exec([
      { key: "fx_base_rate", value: "1650" },
      { key: "fx_markup_rate", value: "0" },
    ]));
    expect(c.markupRate).toBe(0);
    expect(c.effectiveRate).toBe(1650);
  });



  it("treats an absent active flag as active, so existing deployments keep working", async () => {
    /*
     * A base rate is now part of "configured", so this seeds one. The property under test is the
     * FLAG's default, not whether a rate exists — and an unconfigured rate forcing `isActive` false
     * would otherwise mask it.
     */
    expect((await getFxConfig(exec([{ key: "fx_base_rate", value: "1500" }]))).isActive).toBe(true);
  });

  it.each([["false", false], ["0", false], ["true", true], ["TRUE", true]])(
    "reads fx_is_active=%s as %s",
    async (value, expected) => {
      const c = await getFxConfig(exec([
        { key: "fx_base_rate", value: "1500" },
        { key: "fx_is_active", value: value as string },
      ]));
      expect(c.isActive).toBe(expected);
    },
  );

  it("forces inactive when there is no rate, whatever the flag says", async () => {
    /*
     * The flag and the rate are independent settings, and `isActive` is the gate every caller
     * already checks — so "no rate configured" has to close it too, or a caller that trusts the
     * flag alone would quote from NaN.
     */
    const c = await getFxConfig(exec([{ key: "fx_is_active", value: "true" }]));
    expect(c.isActive).toBe(false);
    expect(c.configError).toMatch(/fx_base_rate/);
  });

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
    /*
     * The markers moved when the two funding branches were unified into one currency-aware
     * path: the debit note is now built per currency (`fundingNote`) and the issuer call is
     * `fundCardAtIssuer`. The invariant under test is unchanged and now covers BOTH currencies,
     * which is the point of the unification — there is no longer a naira path that could take
     * the money in a different order, or without calling anyone at all.
     */
    const debitIdx = routes.indexOf("storage.debitWallet(");
    const issuerIdx = routes.indexOf("cardAdapter.fundCardAtIssuer");
    expect(debitIdx, "the wallet debit must exist").toBeGreaterThan(-1);
    expect(issuerIdx, "the issuer funding call must exist").toBeGreaterThan(-1);
    expect(debitIdx, "the wallet debit must come BEFORE the issuer call").toBeLessThan(issuerIdx);
  });

  it("refunds the customer when the issuer refuses after we have taken the money", () => {
    // Window widened from 2500, then to 6000, then to 8000, now to 9500. Each time for the same
    // reason and it is worth stating rather than just bumping: what sits between the issuer call
    // and the refund keeps growing because that gap IS the indeterminate handling. It enqueues
    // the funding for reconciliation (`recordIndeterminateFunding`), which is what finally
    // resolves the state this test's sibling below protects, and that row now also carries the
    // wallet transaction it debited — plus the 202 copy no longer promises a duration.
    const issuerIdx = routes.indexOf("cardAdapter.fundCardAtIssuer");
    const after = routes.slice(issuerIdx, issuerIdx + 9500);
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
    const issuerIdx = routes.indexOf("cardAdapter.fundCardAtIssuer");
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

  it("stores only the issuer transaction id as funding identity and claims application separately", () => {
    const observeIdx = routes.indexOf("observeFundingTransaction(tx, fundingIdentity, {");
    expect(observeIdx).toBeGreaterThan(-1);
    const row = routes.slice(observeIdx, observeIdx + 2200);
    expect(row).toMatch(/providerRef:\s*\n?\s*fundingIdentity\.providerTransactionId/);
    expect(row).toContain('status: fundingIdentity.providerTransactionId ? "SUCCESS" : "PENDING"');
    expect(routes).toContain("fundingLog.balanceApplicationClaimed");
    const noIdGuard = routes.indexOf("if (!fundingIdentity.providerTransactionId)", observeIdx);
    expect(noIdGuard).toBeGreaterThan(observeIdx);
    // Window widened from 2600 to 4800: the branch now also records the evidence that makes the
    // row resolvable by hand — the wallet debit, the ledger observation and the unbooked spread.
    const noIdBranch = routes.slice(noIdGuard, noIdGuard + 4800);
    expect(noIdBranch).toContain("recordIndeterminateFunding");
    expect(noIdBranch).toContain("providerReference: fundingIdentity.providerReference");
    expect(noIdBranch).toContain('res.status(202).json({');
    expect(noIdBranch).toContain("local relative balance application was withheld");
    /*
     * The row has to be resolvable without matching money by amount and time. All three of these
     * were hardcoded null or simply not passed, on the branch whose rows only a human can close:
     * the naira debit this funding took, the ledger observation written for it, and the FX spread
     * that was earned and deliberately not booked because identity was never established.
     */
    expect(noIdBranch).toContain("walletTransactionId: fundingDebit?.id ?? null");
    expect(noIdBranch).toContain("observationCardTransactionId: fundingObservationId");
    expect(noIdBranch).toContain('pendingFxSpreadNgn: cardCurrency === "NGN" ? null : quote.fxSpreadNgn');
    expect(noIdBranch).not.toContain("walletTransactionId: null");

    expect(fundingIdentityHelper).toContain("eq(cardTransactions.providerTransactionId");
    expect(fundingIdentityHelper).not.toContain("eq(cardTransactions.providerReference");
    expect(fundingIdentityHelper).toContain("isNull(cardTransactions.fundingBalanceAppliedAt)");

    expect(fundingIdentityMigration).toContain("CREATE UNIQUE INDEX CONCURRENTLY");
    expect(fundingIdentityMigration).not.toMatch(/CREATE UNIQUE INDEX[^\n]*provider_ref_idx/);
    expect(fundingIdentityMigration).toContain("verifyCardTransactionIdentityMigration");
    expect(fundingIdentityMigration).toContain("ERRCODE = '57P03'");
    expect(fundingIdentityMigration).not.toContain("process.argv");
    expect(fundingIdentityMigrationCli).toContain("runCardTransactionIdentityDeploymentMigration");
    expect(fundingIdentityMigrationCli).toContain('phase !== "prepare" && phase !== "finalize"');
    expect(fundingIdentityMigrationCli).not.toContain("pathToFileURL");

    expect(transactionActivity).toContain("provider && transactionId");
    expect(transactionActivity).not.toContain("legacyReference");
    expect(transactionActivity).not.toContain("reference ? `${provider}:reference");
  });

  it("rejects narrower, broader, and stale same-named funding identity indexes", () => {
    const predicate =
      "provider_event_type = 'FUNDING'::text AND provider_transaction_id IS NOT NULL OR " +
      "provider_event_type IS NULL AND provider_name IS NULL AND provider_transaction_id IS NULL " +
      "AND provider_ref IS NOT NULL AND (source_amount_ngn IS NOT NULL OR " +
      "description ~~ 'Refund of tx #% to card:%'::text) AND type = 'CREDIT'::text";
    const expected = {
      is_unique: true,
      is_valid: true,
      is_ready: true,
      key_count: 2,
      attribute_count: 2,
      access_method: "btree",
      key_expressions: ["card_id", "COALESCE(provider_transaction_id, provider_ref)"],
      definition: "unused: structural fields are authoritative",
      predicate,
    };

    expect(isCompatibleCardTransactionIdentityIndex(expected)).toBe(true);
    expect(
      isCompatibleCardTransactionIdentityIndex({
        ...expected,
        predicate: predicate.replace(
          " OR description ~~ 'Refund of tx #% to card:%'::text",
          "",
        ),
      }),
    ).toBe(false);
    expect(
      isCompatibleCardTransactionIdentityIndex({
        ...expected,
        predicate: predicate.replace(" AND provider_name IS NULL", ""),
      }),
    ).toBe(false);
    expect(
      isCompatibleCardTransactionIdentityIndex({
        ...expected,
        key_expressions: ["card_id", "provider_ref"],
      }),
    ).toBe(false);
    expect(
      isCompatibleCardTransactionIdentityIndex({ ...expected, attribute_count: 3 }),
    ).toBe(false);
  });

  it("no longer exposes a function that converts and funds in one step", () => {
    // Keeping `fundCardUsd` around would let the ordering bug be reintroduced by
    // anyone who called the convenient-looking helper.
    expect("fundCardUsd" in cardAdapterModule).toBe(false);
    /*
     * `fundCardAtIssuer` is the currency-aware successor. `fundCardUsdAtIssuer` is retained as
     * the USD-named wrapper the payment seam still uses, so both are expected to exist — what
     * must NOT exist is `fundCardNgn`, the local no-op that credited a card the issuer knew
     * nothing about. Asserted here as well as in the containment test, because this is the file
     * a reader lands in when asking how funding is shaped.
     */
    expect(typeof (cardAdapterModule as any).fundCardAtIssuer).toBe("function");
    expect("fundCardNgn" in cardAdapterModule).toBe(false);
  });

  it("records FX revenue from the naira spread, not the old USD figure", () => {
    /*
     * Located on the revenue category rather than on the literal indentation of the call. The
     * call is now nested inside a `cardCurrency !== "NGN"` guard — a naira funding crosses no
     * currency and was booking a ₦0.00 row described as a conversion "at ₦1.00/$" — and this
     * assertion was anchored to `recordRevenue(\n        "fx_spread"`, eight spaces exactly. It
     * failed on the indentation change, which is the right time to learn that an assertion
     * about WHICH FIGURE is booked was pinned to whitespace.
     */
    const revenueIdx = routes.indexOf('"fx_spread"');
    expect(revenueIdx).toBeGreaterThan(-1);
    const call = routes.slice(revenueIdx, revenueIdx + 400);
    expect(call).toMatch(/quote\.fxSpreadNgn/);
    // The old expression must be gone entirely.
    expect(routes).not.toMatch(/fxProfit/);

    /*
     * And it is booked ONLY once the issuer's identity is established.
     *
     * The no-transaction-id branch returns before this write, on purpose: recognising revenue on a
     * credit whose identity is unproven reports income for money that may not have moved. That
     * makes the spread unbooked rather than unearned, so the reconciliation row carries the figure
     * (`pendingFxSpreadNgn`) and resolution books it. Asserted by position, because the whole
     * property is which side of the early return the write sits on.
     */
    const noIdGuardIdx = routes.indexOf("if (!fundingIdentity.providerTransactionId)");
    expect(noIdGuardIdx).toBeGreaterThan(-1);
    expect(noIdGuardIdx, "the revenue write must come AFTER the no-identity return").toBeLessThan(
      revenueIdx,
    );
    expect(routes.slice(noIdGuardIdx, revenueIdx)).toMatch(/pendingFxSpreadNgn/);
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
  /**
   * A config for the outbound direction.
   *
   * The two positional arguments are the INBOUND rate and spread, and the outbound pair inherits
   * them unless overridden — which is what `getFxConfig` does when the operator has not configured
   * a withdrawal rate. Every assertion below written before the directions could differ therefore
   * still describes the shipped default, where they are equal.
   */
  const config = (
    baseRate: number,
    markupRate: number,
    withdrawal: { baseRate?: number; markupRate?: number } = {},
  ) => ({
    baseRate,
    markupRate,
    effectiveRate: baseRate * (1 + markupRate),
    isActive: true,
    minFundNgn: null,
    maxFundNgn: null,
    source: "operator" as const,
    // A configured deployment, which is what every assertion below describes.
    configError: null,
    updatedAt: null,
    updatedBy: null,
    withdrawalBaseRate: withdrawal.baseRate ?? baseRate,
    withdrawalMarkupRate: withdrawal.markupRate ?? markupRate,
    withdrawalRateSource:
      withdrawal.baseRate !== undefined || withdrawal.markupRate !== undefined
        ? ("operator" as const)
        : ("inherited" as const),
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
      configError: null,
      updatedAt: null,
      updatedBy: null,
      withdrawalBaseRate: 1700,
      withdrawalMarkupRate: 0.015,
      withdrawalRateSource: "inherited" as const,
    };
    expect(usdToNgnAtBase(config, 10)).toBe(17_000);
    expect(quoteUsdToNgn(config, 10).amountNgn).toBeLessThan(usdToNgnAtBase(config, 10));
  });

  it("reverses at the FUNDING rate even when withdrawal is priced separately", () => {
    /*
     * `usdToNgnAtBase` reads like a USD → NGN conversion, so the outbound rate looks like the
     * obvious input. It is the wrong one: this function undoes an INBOUND conversion, and a
     * reversal has to return the naira the customer originally paid.
     *
     * Once the two directions can be configured apart, reading the withdrawal rate here would turn
     * every reversal into a small FX trade of exactly the size an operator had deliberately put
     * between the two rates. Pinned with a wide, obvious gap so the failure is unmistakable.
     */
    const divergent = {
      baseRate: 1700,
      markupRate: 0.015,
      effectiveRate: 1700 * 1.015,
      isActive: true,
      minFundNgn: null,
      maxFundNgn: null,
      source: "operator" as const,
      configError: null,
      updatedAt: null,
      updatedBy: null,
      withdrawalBaseRate: 1400,
      withdrawalMarkupRate: 0.05,
      withdrawalRateSource: "operator" as const,
    };
    expect(usdToNgnAtBase(divergent, 10)).toBe(17_000);
    // And emphatically not the withdrawal figure.
    expect(usdToNgnAtBase(divergent, 10)).not.toBe(14_000);
  });
});


/**
 * The two directions, priced independently.
 * ─────────────────────────────────────────────────────────────────────────────
 * One wholesale rate and one spread used to serve both directions, so a rate change made to price
 * funding correctly silently repriced withdrawal in the opposite direction. Funding BUYS dollars at
 * whatever the market asks; withdrawal SELLS dollars PulsePay already holds. They are different
 * trades and the owner asked for them to be configurable apart.
 *
 * The compatibility rule these tests exist to pin: each outbound key falls back INDEPENDENTLY to
 * its inbound counterpart, so a deployment that sets neither behaves exactly as it did before.
 */
describe("the outbound direction is configured separately", () => {
  describe("getFxConfig inheritance", () => {
    it("inherits both from the funding pair when neither is set", async () => {
      const c = await getFxConfig(exec([
        { key: "fx_base_rate", value: "1400" },
        { key: "fx_markup_rate", value: "0.015" },
      ]));
      expect(c.withdrawalBaseRate).toBe(1400);
      expect(c.withdrawalMarkupRate).toBe(0.015);
      expect(c.withdrawalRateSource).toBe("inherited");
    });

    it("uses the operator's own pair when both are set", async () => {
      const c = await getFxConfig(exec([
        { key: "fx_base_rate", value: "1400" },
        { key: "fx_markup_rate", value: "0.015" },
        { key: "fx_withdrawal_base_rate", value: "1380" },
        { key: "fx_withdrawal_markup_rate", value: "0.02" },
      ]));
      expect(c.withdrawalBaseRate).toBe(1380);
      expect(c.withdrawalMarkupRate).toBe(0.02);
      expect(c.withdrawalRateSource).toBe("operator");
      // And the inbound direction is untouched by any of it.
      expect(c.baseRate).toBe(1400);
      expect(c.markupRate).toBe(0.015);
    });

    it("falls back key by key, so setting only the rate is a complete configuration", async () => {
      /*
       * Independent fallback rather than all-or-nothing. Treating the pair as a unit would force an
       * operator who only wants a different withdrawal RATE to restate a spread they were happy
       * with — and a restated value silently stops tracking the one it was copied from.
       */
      const rateOnly = await getFxConfig(exec([
        { key: "fx_base_rate", value: "1400" },
        { key: "fx_markup_rate", value: "0.015" },
        { key: "fx_withdrawal_base_rate", value: "1380" },
      ]));
      expect(rateOnly.withdrawalBaseRate).toBe(1380);
      expect(rateOnly.withdrawalMarkupRate).toBe(0.015);
      expect(rateOnly.withdrawalRateSource).toBe("operator");

      const spreadOnly = await getFxConfig(exec([
        { key: "fx_base_rate", value: "1400" },
        { key: "fx_markup_rate", value: "0.015" },
        { key: "fx_withdrawal_markup_rate", value: "0.03" },
      ]));
      expect(spreadOnly.withdrawalBaseRate).toBe(1400);
      expect(spreadOnly.withdrawalMarkupRate).toBe(0.03);
      expect(spreadOnly.withdrawalRateSource).toBe("operator");
    });

    it("treats a zero withdrawal SPREAD as a real choice, not as unset", async () => {
      /*
       * The same distinction the inbound spread already makes: passing the wholesale rate through
       * is a legitimate policy. A parser that read 0 as "unset" would silently reinstate the
       * funding spread on an operator who had deliberately removed it.
       */
      const c = await getFxConfig(exec([
        { key: "fx_base_rate", value: "1400" },
        { key: "fx_markup_rate", value: "0.015" },
        { key: "fx_withdrawal_markup_rate", value: "0" },
      ]));
      expect(c.withdrawalMarkupRate).toBe(0);
      expect(c.withdrawalRateSource).toBe("operator");
    });

    it.each(["0", "-1", "abc", ""])(
      "ignores a withdrawal RATE of %p and inherits instead of quoting nonsense",
      async (bad) => {
        const c = await getFxConfig(exec([
          { key: "fx_base_rate", value: "1400" },
          { key: "fx_withdrawal_base_rate", value: bad },
        ]));
        expect(c.withdrawalBaseRate).toBe(1400);
      },
    );

    it("inherits the funding FALLBACK too, when nothing at all is configured", async () => {
      // A deployment with an empty table must still quote a withdrawal, at the same rate it quotes
      // a funding. Refusing to answer would take withdrawals down entirely.
      const c = await getFxConfig(exec([]));
      expect(c.withdrawalBaseRate).toBe(c.baseRate);
      expect(c.withdrawalMarkupRate).toBe(c.markupRate);
      expect(c.withdrawalRateSource).toBe("inherited");
    });
  });

  describe("quoteUsdToNgn honours the outbound pair", () => {
    const cfg = (
      baseRate: number,
      markupRate: number,
      withdrawalBaseRate: number,
      withdrawalMarkupRate: number,
    ) => ({
      baseRate,
      markupRate,
      effectiveRate: baseRate * (1 + markupRate),
      isActive: true,
      minFundNgn: null,
      maxFundNgn: null,
      source: "operator" as const,
      configError: null,
      updatedAt: null,
      updatedBy: null,
      withdrawalBaseRate,
      withdrawalMarkupRate,
      withdrawalRateSource: "operator" as const,
    });

    it("converts at the withdrawal rate, not the funding rate", () => {
      // $10 at the withdrawal rate of ₦1,380 is ₦13,800 — not ₦14,000 at the funding rate.
      const q = quoteUsdToNgn(cfg(1400, 0.015, 1380, 0.02), 10);
      expect(q.grossNgn).toBe(13_800);
      expect(q.feeNgn).toBe(276);
      expect(q.amountNgn).toBe(13_524);
    });

    it("reports the OUTBOUND pair, because that is what the ledger row stores", () => {
      /*
       * `cards/withdrawal.ts` writes `quote.baseRate` and `quote.markupRate` into the withdrawal's
       * `card_transactions` row. Reporting the funding pair here would make the row disagree with
       * the money the customer actually received — and it is the row a reversal later reads.
       */
      const q = quoteUsdToNgn(cfg(1400, 0.015, 1380, 0.02), 10);
      expect(q.baseRate).toBe(1380);
      expect(q.markupRate).toBe(0.02);
    });

    it("leaves the funding direction completely unaffected", () => {
      const config = cfg(1400, 0.015, 1380, 0.05);
      const funding = quoteNgnToUsd(config, 14_210);
      // 1400 × 1.015 = 1421, so ₦14,210 buys exactly $10 regardless of any withdrawal setting.
      expect(funding.amountUsd).toBe(10);
      expect(funding.baseRate).toBe(1400);
      expect(funding.markupRate).toBe(0.015);
    });

    it("still matches the old single-rate behaviour when the pair is inherited", () => {
      /*
       * The compatibility claim, asserted rather than argued: with the outbound pair equal to the
       * inbound one, the numbers are the ones this file already pinned before the split existed.
       */
      const q = quoteUsdToNgn(cfg(1700, 0.015, 1700, 0.015), 10);
      expect(q.grossNgn).toBe(17_000);
      expect(q.feeNgn).toBe(255);
      expect(q.amountNgn).toBe(16_745);
    });
  });

  describe("validation treats the two directions identically", () => {
    /*
     * Compares the two implementations against EACH OTHER over one table of inputs, rather than
     * testing each separately. A withdrawal rate validated more loosely than a funding rate is a
     * hole with exactly the shape of the defect `validateFxSetting` was written to close — an
     * operator's typo accepted, then silently rescued by a reader's fallback at a rate nobody chose.
     */
    const RATE_CASES = ["1650", "1400.55", "abc", "", "0", "-100", "16.50", "165000", "99", "100"];
    const SPREAD_CASES = ["0", "0.015", "0.5", "0.51", "15", "-0.01", "abc", ""];

    it.each(RATE_CASES)("fx_withdrawal_base_rate agrees with fx_base_rate on %p", (value) => {
      const funding = validateFxSetting("fx_base_rate", value);
      const withdrawal = validateFxSetting("fx_withdrawal_base_rate", value);
      expect(withdrawal.ok).toBe(funding.ok);
    });

    it.each(SPREAD_CASES)("fx_withdrawal_markup_rate agrees with fx_markup_rate on %p", (value) => {
      const funding = validateFxSetting("fx_markup_rate", value);
      const withdrawal = validateFxSetting("fx_withdrawal_markup_rate", value);
      expect(withdrawal.ok).toBe(funding.ok);
    });

    it("names the key that was actually wrong in the error message", () => {
      // A message that said "fx_base_rate" while the operator was editing the withdrawal rate would
      // send them to the wrong field.
      const err = validateFxSetting("fx_withdrawal_base_rate", "16.5").error ?? "";
      expect(err).toContain("fx_withdrawal_base_rate");
      expect(err).not.toContain("fx_base_rate of");
    });

    it("accepts both new keys as known settings, so the PATCH route will upsert them", () => {
      /*
       * `PATCH /api/admin/card-settings/:key` upserts a key when `isFxSettingKey` recognises it and
       * 404s otherwise. These two are deliberately UNSEEDED — an absent row means "inherit" — so
       * without this they could never be saved at all.
       */
      expect(isFxSettingKey("fx_withdrawal_base_rate")).toBe(true);
      expect(isFxSettingKey("fx_withdrawal_markup_rate")).toBe(true);
    });
  });
});
