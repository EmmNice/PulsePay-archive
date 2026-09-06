/**
 * Operator-configurable tier limits.
 * ─────────────────────────────────────────────────────────────────────────────
 * Three separable properties, and the third is the one that nearly shipped broken.
 *
 * 1. A configured limit is honoured — otherwise the setting is decoration.
 * 2. A configured limit CANNOT exceed the regulatory ceiling, whether it arrives
 *    through the API or is written straight into the table. A limit widened past
 *    what PulsePay is licensed for is not a UX defect, it is unlicensed money
 *    movement, and it would be found by an examiner rather than by us.
 * 3. A failure to READ the configuration inside the debit transaction must not
 *    take the debit down with it.
 *
 * Property 3 is why `effectiveTierLimits` takes `inTransaction`. In Postgres one
 * failed statement aborts the whole transaction, so the try/catch that looks like a
 * safety net is not one: the catch runs, defaults are chosen, and the debit then
 * fails anyway on a poisoned transaction. Nine existing tests failed with
 * "Failed query: UPDATE wallets" — the UPDATE, not the SELECT — which is exactly
 * that poisoning, and is what forced the savepoint.
 */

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
    /*
     * Deliberate. The balance cap is enforced on the inbound credit path through the
     * synchronous `balanceCapFor`, which does not consult settings — so a key for it
     * would be a knob that silently does nothing, which is worse than no knob.
     */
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
    // Says what would actually have to change, rather than implying a bigger number
    // would be accepted with more permissions.
    expect(r.ok === false && r.reason).toContain("licence");
  });

  it("refuses zero, which would read as unlimited but freeze the tier", () => {
    expect(validateTierLimit(1, "daily", 0).ok).toBe(false);
    expect(validateTierLimit(1, "daily", -1).ok).toBe(false);
    expect(validateTierLimit(1, "daily", Number.NaN).ok).toBe(false);
    expect(validateTierLimit(1, "daily", Number.POSITIVE_INFINITY).ok).toBe(false);
  });

  it("lets Tier 3's daily be raised above the shipped default", () => {
    /*
     * The one place the ceiling is deliberately ABOVE the default: ₦2,000,000 shipped
     * against a ₦5,000,000 regulatory figure, so compliance can widen it without a
     * deploy.
     */
    expect(REGULATORY_TIER_CEILINGS[3].daily).toBeGreaterThan(TIER_LIMITS[3].daily);
    expect(validateTierLimit(3, "daily", 5_000_000).ok).toBe(true);
    expect(validateTierLimit(3, "daily", 5_000_001).ok).toBe(false);
  });

  it("has no ceiling below its own default, so the shipped table is itself legal", () => {
    // A default above its ceiling would mean the code ships in a state the validator
    // would refuse to configure — an internally contradictory limit table.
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
    // And leaves every other cap alone.
    expect(limits[1].perTransaction).toBe(TIER_LIMITS[1].perTransaction);
    expect(limits[2].daily).toBe(TIER_LIMITS[2].daily);
  });

  it("ignores a stored value above the ceiling, re-validating on READ", async () => {
    /*
     * The API validates on write, but a value can reach this table by other routes — a
     * hand-run UPDATE during an incident, a restored dump, a migration. Trusting the
     * table would mean the ceiling is enforced only for people who use the front door.
     */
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
    /*
     * The property the savepoint exists for, driven through a real transaction because
     * that is the only place it can be observed. Without `inTransaction`, the SELECT
     * against a missing table aborts the transaction and the INSERT below fails with
     * "current transaction is aborted" — which is how nine unrelated tests failed with
     * an error naming an UPDATE they had every right to expect to succeed.
     */
    await client.exec(`CREATE TABLE IF NOT EXISTS canary (n integer)`);
    await client.exec(`DELETE FROM canary`);
    // Hide the settings table so the read inside the transaction genuinely fails.
    await client.exec(`ALTER TABLE card_settings RENAME TO card_settings_hidden`);

    let limitsSeen: number | null = null;
    try {
      await testDb.transaction(async (tx: any) => {
        const limits = await effectiveTierLimits(tx, { inTransaction: true });
        limitsSeen = limits[1].daily;
      });
    } catch {
      /* handled below via the canary count */
    } finally {
      await client.exec(`ALTER TABLE card_settings_hidden RENAME TO card_settings`);
    }
    expect(limitsSeen).toBe(TIER_LIMITS[1].daily);

    /*
     * Run it again writing through raw SQL on the same transaction, which is the
     * cleanest way to assert "the transaction still works" without depending on a
     * drizzle table object.
     */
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
      // Surfaced so a failure here reads as the poisoning it is, not as a mystery.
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
    // The message quotes the configured figure, so the customer is told the limit
    // actually being applied to them.
    expect(r?.message).toContain("₦10,000");
  });

  it("uses the compiled defaults when no configuration is supplied", () => {
    expect(evaluateSpend({ tier: 1, amount: 40_000, spent: 0 })).toBeNull();
    expect(evaluateSpend({ tier: 1, amount: 60_000, spent: 0 })?.limit).toBe(50_000);
  });

  it("never lets configuration widen a BUSINESS account's limits, which are already unlimited", () => {
    const configured = { ...TIER_LIMITS, 1: { ...TIER_LIMITS[1], daily: 1 } };
    // A business account bypasses the tier table entirely, so a tightened tier limit
    // must not accidentally start applying to it.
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
    // The bug this fixes: at ₦100,000 a Tier 2 customer was refused at half their
    // entitlement and told to upgrade to Tier 3 to unlock what was already theirs.
    expect(evaluateSpend({ tier: 2, amount: 100_000, spent: 100_000 })).toBeNull();
    expect(evaluateSpend({ tier: 2, amount: 1, spent: 200_000 })?.code).toBe(
      "KYC_DAILY_LIMIT_EXCEEDED",
    );
  });

  it("still caps a single transaction at ₦100,000", () => {
    // The two figures are different regulated numbers and tier 2 is the one tier
    // where they diverge: ₦100,000 in one go, ₦200,000 across a day.
    expect(evaluateSpend({ tier: 2, amount: 150_000, spent: 0 })?.code).toBe(
      "KYC_PER_TRANSACTION_LIMIT_EXCEEDED",
    );
  });
});
