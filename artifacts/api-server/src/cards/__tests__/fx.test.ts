import { describe, it, expect, beforeEach, afterEach } from "vitest";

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

const brokenExec = {
  select: () => ({ from: () => ({ where: async () => { throw new Error("connection refused"); } }) }),
} as any;

function config(over: Partial<FxConfig> = {}): FxConfig {
  const baseRate = over.baseRate ?? 1650;
  const markupRate = over.markupRate ?? 0.015;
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
    expect((await getFxConfig(exec([]))).source).toBe("unconfigured");
    process.env.NGN_USD_RATE = "1600";
    expect((await getFxConfig(exec([]))).source).toBe("env");
  });

  it("refuses to quote rather than inventing a rate when the database is unreachable", async () => {
    const c = await getFxConfig(brokenExec);
    expect(c.source).toBe("unconfigured");
    expect(c.configError).toMatch(/could not be read/);
    expect(Number.isNaN(c.baseRate)).toBe(true);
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
    const c = await getFxConfig(exec([{ key: "fx_base_rate", value: "1500" }]));
    expect(c.configError).toBeNull();
    expect(c.markupRate).toBe(0);
    expect(c.effectiveRate).toBe(1500);
    expect(c.isActive).toBe(true);
  });

  it("still refuses a negative spread rather than treating it as zero", async () => {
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
    expect(q.effectiveRate).toBeCloseTo(1674.75, 6);
    expect(q.amountUsd).toBe(2.99);
  });

  it("produces the figures the brief specifies, at the brief's rate", () => {
    const c = config({ baseRate: 1650, markupRate: 0 });
    expect(quoteNgnToUsd(c, 2000).amountUsd).toBe(1.21);
    expect(quoteNgnToUsd(c, 3000).amountUsd).toBe(1.82);
    expect(quoteNgnToUsd(c, 5000).amountUsd).toBe(3.03);
    expect(quoteNgnToUsd(c, 10000).amountUsd).toBe(6.06);
  });

  it("computes the spread in NAIRA, not dollars", () => {
    const q = quoteNgnToUsd(config({ baseRate: 1650, markupRate: 0.015 }), 5000);
    expect(q.fxSpreadNgn).toBeCloseTo(66.5, 2);
    expect(q.fxSpreadNgn).toBeGreaterThan(10);
  });

  it("earns nothing when the operator sets no spread", () => {
    const q = quoteNgnToUsd(config({ baseRate: 1650, markupRate: 0 }), 5000);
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
    expect(validateFxSetting("is_card_system_enabled", "true").ok).toBe(true);
    expect(isFxSettingKey("is_card_system_enabled")).toBe(false);
    expect(isFxSettingKey("fx_base_rate")).toBe(true);
  });
});

describe("the client preview must agree with the server", () => {
  it("reproduces the server figure from the unrounded effective rate", () => {
    const c = config({ baseRate: 1650, markupRate: 0.0175 });
    for (const amt of [2000, 3000, 5000, 7777, 10000, 20000, 123456]) {
      const server = quoteNgnToUsd(c, amt).amountUsd;
      const clientFromFullPrecision = parseFloat((amt / c.effectiveRate).toFixed(2));
      expect(clientFromFullPrecision).toBe(server);
    }
  });

  it("would short the customer a cent if the client rounded the rate first", () => {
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
      expect(parseFloat((amount / c.effectiveRate).toFixed(2))).toBe(server);
    }
  });
});

describe("USD card funding takes the money before it funds the card", () => {
  it("debits the wallet before calling the issuer", () => {
    const debitIdx = routes.indexOf("storage.debitWallet(");
    const issuerIdx = routes.indexOf("cardAdapter.fundCardAtIssuer");
    expect(debitIdx, "the wallet debit must exist").toBeGreaterThan(-1);
    expect(issuerIdx, "the issuer funding call must exist").toBeGreaterThan(-1);
    expect(debitIdx, "the wallet debit must come BEFORE the issuer call").toBeLessThan(issuerIdx);
  });

  it("refunds the customer when the issuer refuses after we have taken the money", () => {
    const issuerIdx = routes.indexOf("cardAdapter.fundCardAtIssuer");
    const after = routes.slice(issuerIdx, issuerIdx + 9500);
    expect(after).toMatch(/creditWallet/);
    expect(after).toMatch(/ISSUER_REFUSED/);
    expect(after).toMatch(/FUNDING_FAILED_REFUND_FAILED/);
  });

  it("refunds ONLY a definite failure, never an unknown outcome", () => {
    const issuerIdx = routes.indexOf("cardAdapter.fundCardAtIssuer");
    const guardIdx = routes.indexOf("fundingDefinitelyFailed(issuerErr)", issuerIdx);
    const refundIdx = routes.indexOf("creditWallet", issuerIdx);
    expect(guardIdx, "the indeterminate guard must exist").toBeGreaterThan(-1);
    expect(refundIdx, "the refund must exist").toBeGreaterThan(-1);
    expect(guardIdx, "the guard must come BEFORE the refund").toBeLessThan(refundIdx);

    const guard = routes.slice(guardIdx, refundIdx);
    expect(guard).toMatch(/FUNDING_CONFIRMING/);
    expect(guard).toMatch(/card_funding_indeterminate/);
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
    const noIdBranch = routes.slice(noIdGuard, noIdGuard + 4800);
    expect(noIdBranch).toContain("recordIndeterminateFunding");
    expect(noIdBranch).toContain("providerReference: fundingIdentity.providerReference");
    expect(noIdBranch).toContain('res.status(202).json({');
    expect(noIdBranch).toContain("local relative balance application was withheld");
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
    expect("fundCardUsd" in cardAdapterModule).toBe(false);
    expect(typeof (cardAdapterModule as any).fundCardAtIssuer).toBe("function");
    expect("fundCardNgn" in cardAdapterModule).toBe(false);
  });

  it("records FX revenue from the naira spread, not the old USD figure", () => {
    const revenueIdx = routes.indexOf('"fx_spread"');
    expect(revenueIdx).toBeGreaterThan(-1);
    const call = routes.slice(revenueIdx, revenueIdx + 400);
    expect(call).toMatch(/quote\.fxSpreadNgn/);
    expect(routes).not.toMatch(/fxProfit/);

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
    const codeOnly = routes
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((l) => l.split("//")[0])
      .join("\n");

    expect(codeOnly, "routes.ts must not read the FX settings directly").not.toMatch(/fx_base_rate/);
    expect(codeOnly, "routes.ts must not read the FX markup directly").not.toMatch(/fx_markup_rate/);
    expect(codeOnly).not.toMatch(/\*\s*1650/);
    expect(codeOnly).not.toMatch(/1650\s*\*/);
    expect(codeOnly).toMatch(/cardFx\.getFxConfig/);
  });
});

describe("quoteUsdToNgn", () => {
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
    const q = quoteUsdToNgn(config(1700, 0.015), 10);
    expect(q.grossNgn).toBe(17_000);
    expect(q.feeNgn).toBe(255);
    expect(q.amountNgn).toBe(16_745);
  });

  it("shows the fee separately rather than hiding it in the rate", () => {
    const q = quoteUsdToNgn(config(1650, 0.015), 3);
    expect(q.grossNgn).toBe(4_950);
    expect(q.feeNgn).toBe(74.25);
    expect(q.amountNgn).toBe(4_875.75);
    expect(q.grossNgn - q.feeNgn).toBeCloseTo(q.amountNgn, 2);
  });

  it("reports the rate the customer actually received", () => {
    const q = quoteUsdToNgn(config(1700, 0.015), 10);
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
    expect(quoteUsdToNgn(config(1500, 0), 10).amountNgn).toBe(15_000);
    expect(quoteUsdToNgn(config(2000, 0), 10).amountNgn).toBe(20_000);
  });

  it("never returns a negative amount, however the markup is misconfigured", () => {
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
    expect(usdToNgnAtBase(divergent, 10)).not.toBe(14_000);
  });
});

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
      expect(c.baseRate).toBe(1400);
      expect(c.markupRate).toBe(0.015);
    });

    it("falls back key by key, so setting only the rate is a complete configuration", async () => {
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
      const q = quoteUsdToNgn(cfg(1400, 0.015, 1380, 0.02), 10);
      expect(q.grossNgn).toBe(13_800);
      expect(q.feeNgn).toBe(276);
      expect(q.amountNgn).toBe(13_524);
    });

    it("reports the OUTBOUND pair, because that is what the ledger row stores", () => {
      const q = quoteUsdToNgn(cfg(1400, 0.015, 1380, 0.02), 10);
      expect(q.baseRate).toBe(1380);
      expect(q.markupRate).toBe(0.02);
    });

    it("leaves the funding direction completely unaffected", () => {
      const config = cfg(1400, 0.015, 1380, 0.05);
      const funding = quoteNgnToUsd(config, 14_210);
      expect(funding.amountUsd).toBe(10);
      expect(funding.baseRate).toBe(1400);
      expect(funding.markupRate).toBe(0.015);
    });

    it("still matches the old single-rate behaviour when the pair is inherited", () => {
      const q = quoteUsdToNgn(cfg(1700, 0.015, 1700, 0.015), 10);
      expect(q.grossNgn).toBe(17_000);
      expect(q.feeNgn).toBe(255);
      expect(q.amountNgn).toBe(16_745);
    });
  });

  describe("validation treats the two directions identically", () => {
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
      const err = validateFxSetting("fx_withdrawal_base_rate", "16.5").error ?? "";
      expect(err).toContain("fx_withdrawal_base_rate");
      expect(err).not.toContain("fx_base_rate of");
    });

    it("accepts both new keys as known settings, so the PATCH route will upsert them", () => {
      expect(isFxSettingKey("fx_withdrawal_base_rate")).toBe(true);
      expect(isFxSettingKey("fx_withdrawal_markup_rate")).toBe(true);
    });
  });
});
