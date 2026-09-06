/**
 * The operator-configured decline policy: how settings are parsed, and what the admin
 * panel is allowed to save.
 *
 * No database here. `cardFailurePolicy` issues exactly one select and everything else is
 * parsing, so a fake executor — the same one `fx.test.ts` uses — keeps the assertions
 * about the *rules* rather than about Postgres. The database-level guarantees are covered
 * in `failures.test.ts`, which does run real Postgres because there the guarantee under
 * test IS a unique index.
 *
 * The bias throughout: a bad setting must degrade to the safe compiled default, never to
 * "charge more" or "freeze more".
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  cardFailurePolicy,
  validateFailureSetting,
  FAILURE_SETTING_SEEDS,
  DEFAULT_FAILED_TXN_FEE_USD,
  DEFAULT_FREEZE_AFTER_DECLINES,
  DEFAULT_PROTECTION_THRESHOLD,
  DEFAULT_PROTECTION_WINDOW_HOURS,
  MAX_FAILED_TXN_FEE_USD,
} = await import("../failurePolicy.js");
const { DEFAULT_PROTECTION_CATEGORIES, FAILURE_CATEGORIES } = await import(
  "../declineReasons.js"
);
const { validateFxSetting, isFxSettingKey } = await import("../fx.js");

/** A Drizzle-shaped stand-in: one select, one from, one where. */
function exec(rows: Array<{ key: string; value: string }>) {
  return {
    select: () => ({ from: () => ({ where: async () => rows }) }),
  } as any;
}

const brokenExec = {
  select: () => ({
    from: () => ({
      where: async () => {
        throw new Error('relation "card_settings" does not exist');
      },
    }),
  }),
} as any;

/** One setting on its own, so each test states only the value it cares about. */
const only = (key: string, value: string) => exec([{ key, value }]);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

// ── Defaults ─────────────────────────────────────────────────────────────────

describe("with nothing configured", () => {
  it("returns the compiled defaults and says they are fallbacks", async () => {
    const p = await cardFailurePolicy(exec([]));

    expect(p.failedTxnFeeUsd).toBe(DEFAULT_FAILED_TXN_FEE_USD);
    expect(p.threshold).toBe(DEFAULT_PROTECTION_THRESHOLD);
    expect(p.windowHours).toBe(DEFAULT_PROTECTION_WINDOW_HOURS);
    expect(p.eligibleCategories).toEqual(DEFAULT_PROTECTION_CATEGORIES);
    expect(p.source).toEqual({
      fee: "fallback",
      threshold: "fallback",
      freezeAfter: "fallback",
      window: "fallback",
      categories: "fallback",
    });
  });

  it("defaults the fee to the $1.00 the product rules specify", async () => {
    expect(DEFAULT_FAILED_TXN_FEE_USD).toBe(1.0);
  });

  it("counts only insufficient-funds failures by default", async () => {
    // The narrow end deliberately: a freeze is a blunt instrument and only the
    // arrears case has an exit (paying) that a freeze is the right lever for.
    expect(DEFAULT_PROTECTION_CATEGORIES).toEqual(["INSUFFICIENT_FUNDS"]);
  });

  it("still returns a whole policy when the settings table cannot be read", async () => {
    // A decline arriving on a webhook must be recordable even if this query fails;
    // dropping it would lose a real financial event.
    const p = await cardFailurePolicy(brokenExec);
    expect(p.failedTxnFeeUsd).toBe(DEFAULT_FAILED_TXN_FEE_USD);
    expect(p.threshold).toBe(DEFAULT_PROTECTION_THRESHOLD);
    expect(p.source.fee).toBe("fallback");
  });
});

// ── The fee ──────────────────────────────────────────────────────────────────

describe("reading the fee", () => {
  it("uses the operator's value", async () => {
    const p = await cardFailurePolicy(only("card_failed_txn_fee_usd", "2.50"));
    expect(p.failedTxnFeeUsd).toBe(2.5);
    expect(p.source.fee).toBe("operator");
  });

  it("accepts zero, which is how the charge is turned off", async () => {
    const p = await cardFailurePolicy(only("card_failed_txn_fee_usd", "0"));
    expect(p.failedTxnFeeUsd).toBe(0);
    expect(p.source.fee).toBe("operator");
  });

  it("tolerates surrounding whitespace", async () => {
    const p = await cardFailurePolicy(only("card_failed_txn_fee_usd", "  1.75  "));
    expect(p.failedTxnFeeUsd).toBe(1.75);
  });

  it.each(["-1", "abc", "", "  ", "NaN", "1.0.0"])(
    "falls back rather than trusting %o",
    async (value) => {
      const p = await cardFailurePolicy(only("card_failed_txn_fee_usd", value));
      expect(p.failedTxnFeeUsd).toBe(DEFAULT_FAILED_TXN_FEE_USD);
      expect(p.source.fee).toBe("fallback");
    },
  );

  it("ignores a value above the ceiling rather than charging it", async () => {
    // "100" typed where "1.00" was meant. Numerically valid, financially absurd.
    const p = await cardFailurePolicy(only("card_failed_txn_fee_usd", "100"));
    expect(p.failedTxnFeeUsd).toBe(DEFAULT_FAILED_TXN_FEE_USD);
    expect(p.source.fee).toBe("fallback");
  });

  it("accepts exactly the ceiling", async () => {
    const p = await cardFailurePolicy(
      only("card_failed_txn_fee_usd", String(MAX_FAILED_TXN_FEE_USD)),
    );
    expect(p.failedTxnFeeUsd).toBe(MAX_FAILED_TXN_FEE_USD);
    expect(p.source.fee).toBe("operator");
  });
});

// ── Threshold and window ─────────────────────────────────────────────────────

describe("reading the threshold and window", () => {
  it("uses the operator's threshold", async () => {
    const p = await cardFailurePolicy(only("card_failure_protection_threshold", "5"));
    expect(p.threshold).toBe(5);
    expect(p.source.threshold).toBe("operator");
  });

  it("uses the operator's window", async () => {
    const p = await cardFailurePolicy(only("card_failure_protection_window_hours", "72"));
    expect(p.windowHours).toBe(72);
    expect(p.source.window).toBe("operator");
  });

  it.each(["0", "-3", "2.5", "three", ""])(
    "falls back on a threshold of %o",
    async (value) => {
      // Zero is the dangerous one: it would freeze a card on its first decline.
      const p = await cardFailurePolicy(only("card_failure_protection_threshold", value));
      expect(p.threshold).toBe(DEFAULT_PROTECTION_THRESHOLD);
      expect(p.source.threshold).toBe("fallback");
    },
  );

  it.each(["0", "-1", "1.5", "forever"])("falls back on a window of %o", async (value) => {
    const p = await cardFailurePolicy(only("card_failure_protection_window_hours", value));
    expect(p.windowHours).toBe(DEFAULT_PROTECTION_WINDOW_HOURS);
    expect(p.source.window).toBe("fallback");
  });
});

// ── The category list ────────────────────────────────────────────────────────

describe("reading the eligible categories", () => {
  it("parses a comma-separated list", async () => {
    const p = await cardFailurePolicy(
      only("card_failure_protection_categories", "INSUFFICIENT_FUNDS,LIMIT_EXCEEDED"),
    );
    expect(p.eligibleCategories).toEqual(["INSUFFICIENT_FUNDS", "LIMIT_EXCEEDED"]);
    expect(p.source.categories).toBe("operator");
  });

  it("is case- and whitespace-insensitive", async () => {
    const p = await cardFailurePolicy(
      only("card_failure_protection_categories", " insufficient_funds , Expired_Card "),
    );
    expect(p.eligibleCategories).toEqual(["INSUFFICIENT_FUNDS", "EXPIRED_CARD"]);
  });

  it('treats "none" as an explicit, empty list', async () => {
    // Disabling the freeze entirely is a legitimate operator choice, and must be
    // distinguishable from a setting that failed to parse.
    const p = await cardFailurePolicy(only("card_failure_protection_categories", "none"));
    expect(p.eligibleCategories).toEqual([]);
    expect(p.source.categories).toBe("operator");
  });

  it('accepts "NONE" in any case', async () => {
    const p = await cardFailurePolicy(only("card_failure_protection_categories", "NoNe"));
    expect(p.eligibleCategories).toEqual([]);
  });

  it("drops an unknown name but keeps the recognised ones", async () => {
    const p = await cardFailurePolicy(
      only("card_failure_protection_categories", "INSUFFICIENT_FUNDS,WHO_KNOWS"),
    );
    expect(p.eligibleCategories).toEqual(["INSUFFICIENT_FUNDS"]);
    expect(p.source.categories).toBe("operator");
  });

  it("falls back when NO name is recognised, rather than silently disabling", async () => {
    // A typo must not quietly turn the protection off. Falling back to the default
    // keeps it on; returning [] would have disabled it because of a spelling mistake.
    const p = await cardFailurePolicy(
      only("card_failure_protection_categories", "INSUFICIENT_FUNDS"),
    );
    expect(p.eligibleCategories).toEqual(DEFAULT_PROTECTION_CATEGORIES);
    expect(p.source.categories).toBe("fallback");
  });

  it("falls back on an empty string, which is not the same as \"none\"", async () => {
    const p = await cardFailurePolicy(only("card_failure_protection_categories", ""));
    expect(p.eligibleCategories).toEqual(DEFAULT_PROTECTION_CATEGORIES);
    expect(p.source.categories).toBe("fallback");
  });

  it("ignores stray separators", async () => {
    const p = await cardFailurePolicy(
      only("card_failure_protection_categories", ",,INSUFFICIENT_FUNDS,,"),
    );
    expect(p.eligibleCategories).toEqual(["INSUFFICIENT_FUNDS"]);
  });
});

describe("reading everything at once", () => {
  it("keeps the four settings independent", async () => {
    const p = await cardFailurePolicy(
      exec([
        { key: "card_failed_txn_fee_usd", value: "0.75" },
        { key: "card_failure_protection_threshold", value: "4" },
        { key: "card_failure_protection_window_hours", value: "48" },
        { key: "card_failure_protection_categories", value: "TIMEOUT" },
        // An unrelated key in the same table must not confuse the reader.
        { key: "fx_base_rate", value: "1700" },
      ]),
    );
    expect(p.failedTxnFeeUsd).toBe(0.75);
    expect(p.threshold).toBe(4);
    expect(p.windowHours).toBe(48);
    expect(p.eligibleCategories).toEqual(["TIMEOUT"]);
    expect(p.source).toEqual({
      fee: "operator",
      threshold: "operator",
      freezeAfter: "fallback",
      window: "operator",
      categories: "operator",
    });
  });

  it("reports per-setting provenance when only some are configured", async () => {
    const p = await cardFailurePolicy(
      exec([
        { key: "card_failed_txn_fee_usd", value: "2.00" },
        { key: "card_failure_protection_threshold", value: "nonsense" },
      ]),
    );
    expect(p.source.fee).toBe("operator");
    expect(p.source.threshold).toBe("fallback");
    expect(p.source.window).toBe("fallback");
  });
});

// ── Admin validation ─────────────────────────────────────────────────────────

describe("what the admin panel may save", () => {
  it.each([
    ["card_failed_txn_fee_usd", "1.00"],
    ["card_failed_txn_fee_usd", "0"],
    ["card_failure_freeze_after_declines", "1"],
    ["card_failure_protection_threshold", "3"],
    ["card_failure_protection_window_hours", "24"],
    ["card_failure_protection_categories", "INSUFFICIENT_FUNDS"],
    ["card_failure_protection_categories", "none"],
    ["card_failure_protection_categories", "insufficient_funds, limit_exceeded"],
  ])("accepts %s = %o", (key, value) => {
    expect(validateFailureSetting(key, value)).toEqual({ ok: true });
  });

  it.each([
    ["card_failed_txn_fee_usd", "-1"],
    ["card_failed_txn_fee_usd", "abc"],
    ["card_failed_txn_fee_usd", "100"],
    ["card_failure_protection_threshold", "0"],
    ["card_failure_protection_threshold", "2.5"],
    ["card_failure_protection_threshold", "500"],
    ["card_failure_protection_window_hours", "0"],
    ["card_failure_protection_window_hours", "9999"],
    ["card_failure_protection_categories", "NOPE"],
    ["card_failure_protection_categories", ""],
  ])("rejects %s = %o with a reason", (key, value) => {
    const r = validateFailureSetting(key, value);
    expect(r?.ok).toBe(false);
    expect(r?.error).toBeTruthy();
  });

  it("suggests the decimal the operator probably meant", () => {
    // The single most likely admin-panel mistake, so the error says what to type.
    const r = validateFailureSetting("card_failed_txn_fee_usd", "100");
    expect(r?.error).toContain("1.00");
  });

  it("names the valid categories when one is unknown", () => {
    const r = validateFailureSetting("card_failure_protection_categories", "FOO,BAR");
    expect(r?.error).toContain("FOO");
    expect(r?.error).toContain("INSUFFICIENT_FUNDS");
  });

  it("returns null for a key it does not own, so the caller carries on", () => {
    expect(validateFailureSetting("fx_base_rate", "1650")).toBeNull();
  });
});

describe("the admin route reaches this validation", () => {
  // The route calls validateFxSetting, not validateFailureSetting. If that delegation
  // is ever dropped these settings become unvalidated, so assert the seam itself.
  it.each(FAILURE_SETTING_SEEDS.map((s) => s.key))("whitelists %s", (key) => {
    expect(isFxSettingKey(key)).toBe(true);
  });

  it("rejects a bad fee through validateFxSetting", () => {
    expect(validateFxSetting("card_failed_txn_fee_usd", "100").ok).toBe(false);
  });

  it("accepts a good fee through validateFxSetting", () => {
    expect(validateFxSetting("card_failed_txn_fee_usd", "1.50").ok).toBe(true);
  });

  it("rejects an unknown category through validateFxSetting", () => {
    expect(validateFxSetting("card_failure_protection_categories", "MAYBE").ok).toBe(false);
  });

  it("still validates the FX keys it always did", () => {
    expect(validateFxSetting("fx_base_rate", "1650").ok).toBe(true);
    expect(validateFxSetting("fx_base_rate", "-1").ok).toBe(false);
  });
});

// ── Seeds ────────────────────────────────────────────────────────────────────

describe("the migration seeds", () => {
  it("covers every setting this module reads", () => {
    // The admin Save button is disabled until a row exists, so an unseeded setting is
    // an uneditable one. This is the assertion that catches that.
    expect(FAILURE_SETTING_SEEDS.map((s) => s.key).sort()).toEqual(
      [
        "card_failed_txn_fee_usd",
        "card_failure_freeze_after_declines",
        "card_failure_protection_categories",
        "card_failure_protection_threshold",
        "card_failure_protection_window_hours",
      ].sort(),
    );
  });

  it("seeds values that survive its own validation", () => {
    for (const seed of FAILURE_SETTING_SEEDS) {
      expect(validateFailureSetting(seed.key, seed.value)).toEqual({ ok: true });
    }
  });

  it("seeds values that parse back to the compiled defaults", async () => {
    const p = await cardFailurePolicy(
      exec(FAILURE_SETTING_SEEDS.map((s) => ({ key: s.key, value: s.value }))),
    );
    expect(p.failedTxnFeeUsd).toBe(DEFAULT_FAILED_TXN_FEE_USD);
    expect(p.threshold).toBe(DEFAULT_PROTECTION_THRESHOLD);
    expect(p.freezeAfterDeclines).toBe(DEFAULT_FREEZE_AFTER_DECLINES);
    expect(p.windowHours).toBe(DEFAULT_PROTECTION_WINDOW_HOURS);
    expect(p.eligibleCategories).toEqual(DEFAULT_PROTECTION_CATEGORIES);
    /*
     * Every one reads as operator-set, not as a silent fallback. Asserted as "no fallbacks"
     * rather than a fixed-length array so adding a setting cannot make this pass by accident
     * with the new one unseeded — which is exactly what it caught when freeze-after-declines
     * was added to the policy but not to the seeds.
     */
    expect(Object.values(p.source)).not.toContain("fallback");
    expect(Object.keys(p.source)).toHaveLength(FAILURE_SETTING_SEEDS.length);
  });

  it("describes each setting for the operator", () => {
    for (const seed of FAILURE_SETTING_SEEDS) {
      expect(seed.description.length).toBeGreaterThan(20);
    }
  });

  it("names only real categories in the seeded list", () => {
    const seeded = FAILURE_SETTING_SEEDS.find(
      (s) => s.key === "card_failure_protection_categories",
    )!;
    for (const name of seeded.value.split(",")) {
      expect(FAILURE_CATEGORIES).toContain(name.trim());
    }
  });
});
