import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { sql as drizzleSql } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const {
  TIER_LIMITS,
  REGULATORY_TIER_CEILINGS,
  TIER_LIMIT_SETTING_KEYS,
  tierLimitSettingKey,
  validateTierLimit,
  effectiveTierLimits,
  evaluateSpend,
  limitsFor,
} = await import("../limits.js");

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE card_settings (
      id serial PRIMARY KEY,
      key text NOT NULL UNIQUE,
      value text NOT NULL,
      description text,
      updated_at timestamp,
      updated_by text
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM card_settings;`);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

async function setLimit(key: string, value: string): Promise<void> {
  await client.exec(`INSERT INTO card_settings (key, value) VALUES ('${key}', '${value}')`);
}

describe("the setting keys", () => {
  it("covers every tier and both configurable caps", () => {
    expect(TIER_LIMIT_SETTING_KEYS).toHaveLength(8);
    for (const tier of [0, 1, 2, 3] as const) {
      expect(TIER_LIMIT_SETTING_KEYS).toContain(`tier_${tier}_per_txn_limit_ngn`);
      expect(TIER_LIMIT_SETTING_KEYS).toContain(`tier_${tier}_daily_limit_ngn`);
    }
  });

  it("exposes no key for the balance cap", () => {
    expect(TIER_LIMIT_SETTING_KEYS.some((k) => k.includes("balance"))).toBe(false);
  });
});

describe("validateTierLimit", () => {
  it("accepts a value at the regulatory ceiling", () => {
    expect(validateTierLimit(2, "daily", 200_000)).toEqual({ ok: true, value: 200_000 });
  });

  it("accepts a value below the ceiling, because tightening is always allowed", () => {
    expect(validateTierLimit(2, "daily", 50_000)).toEqual({ ok: true, value: 50_000 });
  });

  it("refuses a value above the regulatory ceiling", () => {
    const r = validateTierLimit(1, "daily", 500_000);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toContain("regulatory ceiling");
    expect(r.ok === false && r.reason).toContain("licence");
  });

  it("refuses zero, which would read as unlimited but freeze the tier", () => {
    expect(validateTierLimit(1, "daily", 0).ok).toBe(false);
    expect(validateTierLimit(1, "daily", -1).ok).toBe(false);
    expect(validateTierLimit(1, "daily", Number.NaN).ok).toBe(false);
    expect(validateTierLimit(1, "daily", Number.POSITIVE_INFINITY).ok).toBe(false);
  });

  it("lets Tier 3's daily be raised above the shipped default", () => {
    expect(REGULATORY_TIER_CEILINGS[3].daily).toBeGreaterThan(TIER_LIMITS[3].daily);
    expect(validateTierLimit(3, "daily", 5_000_000).ok).toBe(true);
    expect(validateTierLimit(3, "daily", 5_000_001).ok).toBe(false);
  });

  it("has no ceiling below its own default, so the shipped table is itself legal", () => {
    for (const tier of [0, 1, 2, 3] as const) {
      expect(TIER_LIMITS[tier].perTransaction).toBeLessThanOrEqual(
        REGULATORY_TIER_CEILINGS[tier].perTransaction,
      );
      expect(TIER_LIMITS[tier].daily).toBeLessThanOrEqual(REGULATORY_TIER_CEILINGS[tier].daily);
    }
  });
});

describe("effectiveTierLimits", () => {
  it("returns the compiled defaults when nothing is configured", async () => {
    const limits = await effectiveTierLimits(testDb as any);
    expect(limits[1].daily).toBe(TIER_LIMITS[1].daily);
    expect(limits[2].daily).toBe(200_000);
  });

  it("honours a configured value", async () => {
    await setLimit(tierLimitSettingKey(1, "daily"), "25000");
    const limits = await effectiveTierLimits(testDb as any);
    expect(limits[1].daily).toBe(25_000);
    expect(limits[1].perTransaction).toBe(TIER_LIMITS[1].perTransaction);
    expect(limits[2].daily).toBe(TIER_LIMITS[2].daily);
  });

  it("ignores a stored value above the ceiling, re-validating on READ", async () => {
    await setLimit(tierLimitSettingKey(1, "daily"), "999999999");
    const limits = await effectiveTierLimits(testDb as any);
    expect(limits[1].daily).toBe(TIER_LIMITS[1].daily);
  });

  it("ignores an unparseable value rather than treating it as zero or unlimited", async () => {
    await setLimit(tierLimitSettingKey(1, "daily"), "not-a-number");
    const limits = await effectiveTierLimits(testDb as any);
    expect(limits[1].daily).toBe(TIER_LIMITS[1].daily);
  });

  it("falls back to defaults when the settings table cannot be read", async () => {
    await client.exec(`ALTER TABLE card_settings RENAME TO card_settings_hidden`);
    try {
      const limits = await effectiveTierLimits(testDb as any);
      expect(limits[1].daily).toBe(TIER_LIMITS[1].daily);
      expect(limits[2].daily).toBe(TIER_LIMITS[2].daily);
    } finally {
      await client.exec(`ALTER TABLE card_settings_hidden RENAME TO card_settings`);
    }
  });
});

describe("a failed read inside a transaction does not poison it", () => {
  it("lets the surrounding transaction continue after the settings read fails", async () => {
    await client.exec(`CREATE TABLE IF NOT EXISTS canary (n integer)`);
    await client.exec(`DELETE FROM canary`);
    await client.exec(`ALTER TABLE card_settings RENAME TO card_settings_hidden`);

    let limitsSeen: number | null = null;
    try {
      await testDb.transaction(async (tx: any) => {
        const limits = await effectiveTierLimits(tx, { inTransaction: true });
        limitsSeen = limits[1].daily;
      });
    } catch {
    } finally {
      await client.exec(`ALTER TABLE card_settings_hidden RENAME TO card_settings`);
    }
    expect(limitsSeen).toBe(TIER_LIMITS[1].daily);

    await client.exec(`ALTER TABLE card_settings RENAME TO card_settings_hidden`);
    let committed = false;
    try {
      await testDb.transaction(async (tx: any) => {
        await effectiveTierLimits(tx, { inTransaction: true });
        await tx.execute(drizzleSql`INSERT INTO canary (n) VALUES (1)`);
        committed = true;
      });
    } catch (err) {
      committed = false;
      console.info(`[test] transaction did not survive: ${String(err)}`);
    } finally {
      await client.exec(`ALTER TABLE card_settings_hidden RENAME TO card_settings`);
    }

    expect(committed, "the settings read poisoned the surrounding transaction").toBe(true);
    const rows = await client.query<{ n: number }>(`SELECT n FROM canary`);
    expect(rows.rows, "the write inside the transaction did not commit").toHaveLength(1);
  });
});

describe("the configured limits reach the decision", () => {
  it("rejects against the configured ceiling, not the compiled one", () => {
    const configured = {
      ...TIER_LIMITS,
      1: { ...TIER_LIMITS[1], daily: 10_000, perTransaction: 10_000 },
    };
    const r = evaluateSpend({ tier: 1, amount: 20_000, spent: 0, configured });
    expect(r?.code).toBe("KYC_PER_TRANSACTION_LIMIT_EXCEEDED");
    expect(r?.limit).toBe(10_000);
    expect(r?.message).toContain("₦10,000");
  });

  it("uses the compiled defaults when no configuration is supplied", () => {
    expect(evaluateSpend({ tier: 1, amount: 40_000, spent: 0 })).toBeNull();
    expect(evaluateSpend({ tier: 1, amount: 60_000, spent: 0 })?.limit).toBe(50_000);
  });

  it("never lets configuration widen a BUSINESS account's limits, which are already unlimited", () => {
    const configured = { ...TIER_LIMITS, 1: { ...TIER_LIMITS[1], daily: 1 } };
    expect(limitsFor({ tier: 1, accountType: "BUSINESS", configured }).daily).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  it("applies configuration to an INDIVIDUAL account", () => {
    const configured = { ...TIER_LIMITS, 1: { ...TIER_LIMITS[1], daily: 7_000 } };
    expect(limitsFor({ tier: 1, accountType: "INDIVIDUAL", configured }).daily).toBe(7_000);
  });
});

describe("Tier 2's corrected daily allowance", () => {
  it("permits ₦200,000 across a rolling day", () => {
    expect(evaluateSpend({ tier: 2, amount: 100_000, spent: 100_000 })).toBeNull();
    expect(evaluateSpend({ tier: 2, amount: 1, spent: 200_000 })?.code).toBe(
      "KYC_DAILY_LIMIT_EXCEEDED",
    );
  });

  it("still caps a single transaction at ₦100,000", () => {
    expect(evaluateSpend({ tier: 2, amount: 150_000, spent: 0 })?.code).toBe(
      "KYC_PER_TRANSACTION_LIMIT_EXCEEDED",
    );
  });
});
