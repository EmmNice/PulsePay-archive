import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { sql } from "drizzle-orm";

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
  limitsFor,
  normalizeAccountType,
  evaluateSpend,
  balanceCapFor,
  balanceCapForWallet,
  assertSpendWithinLimits,
  LimitExceededError,
  TIER_LIMITS,
  BUSINESS_LIMITS,
  UNLIMITED,
  formatLimit,
  CBN_REACTIVATION_DAILY_LIMIT,
} = await import("../limits");

const USER = "u1";
const WALLET = 1;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (security_restriction text, duress_pin_hash text, 
      id text PRIMARY KEY,
      kyc_tier integer NOT NULL DEFAULT 0,
      account_type text NOT NULL DEFAULT 'INDIVIDUAL',
      risk_rating text NOT NULL DEFAULT 'LOW',
      reactivation_limit_until timestamp,
      -- Money-out restrictions, all read by assertSpendWithinLimits inside the
      -- debit transaction. Present here so the fixture matches the columns the
      -- production check actually selects.
      account_locked_until timestamp,
      is_manually_locked boolean NOT NULL DEFAULT false,
      -- Post No Debit. Mirrors migrate_pnd.ts. Present because assertSpendWithinLimits and
      -- enforceKycLimits both name this column in their in-transaction read, so its absence
      -- fails the query rather than the limit check — an error nowhere near the code under test.
      pnd_restricted_at timestamp,
      -- The Premium VIP per-user grant. assertSpendWithinLimits selects these INSIDE the debit
      -- transaction, so a users table without them fails every debit, not just a VIP's.
      -- (No backticks here: this SQL lives in a template literal, and one would end it.)
      premium_vip_daily_ngn numeric(14,2),
      premium_vip_per_txn_ngn numeric(14,2),
      premium_vip_balance_uncapped boolean NOT NULL DEFAULT false,
      transfer_hold_until timestamp,
      transfer_hold_reason text,
      postal_code                   varchar
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id text NOT NULL,
      balance numeric(12,2) NOT NULL DEFAULT 0
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      from_wallet_id integer,
      to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      type text NOT NULL,
      direction text,
      status text NOT NULL DEFAULT 'completed',
      created_at timestamp NOT NULL DEFAULT now(),
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
  `);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM transactions; DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id, kyc_tier, account_type) VALUES ('${USER}', 1, 'INDIVIDUAL');
    INSERT INTO wallets (id, user_id, balance) VALUES (${WALLET}, '${USER}', 100000000.00);
    SELECT setval('wallets_id_seq', 1);
  `);
});

afterAll(async () => {
  await client.close();
});

async function setAccountType(type: string): Promise<void> {
  await client.exec(`UPDATE users SET account_type = '${type}' WHERE id = '${USER}'`);
}

async function attemptSpend(amount: number): Promise<"ok" | "limit"> {
  try {
    await testDb.transaction(async (tx) => {
      await assertSpendWithinLimits(tx, { userId: USER, walletId: WALLET, amount });
      await tx.execute(sql`UPDATE wallets SET balance = balance - ${amount} WHERE id = ${WALLET}`);
      await tx.execute(
        sql`INSERT INTO transactions (from_wallet_id, amount, type, direction, status)
            VALUES (${WALLET}, ${amount}, 'airtime', 'DEBIT', 'completed')`,
      );
    });
    return "ok";
  } catch (e) {
    if (e instanceof LimitExceededError) return "limit";
    throw e;
  }
}

describe("a business account cannot be claimed, only granted", () => {
  it("treats anything that is not exactly BUSINESS as an individual", () => {
    for (const value of [null, undefined, "", "individual", "INDIVIDUAL", "Corp", "true", "1", "BUSINESS_PENDING"]) {
      expect(normalizeAccountType(value)).toBe("INDIVIDUAL");
    }
  });

  it("recognises BUSINESS case-insensitively, since the column is free text", () => {
    expect(normalizeAccountType("BUSINESS")).toBe("BUSINESS");
    expect(normalizeAccountType("business")).toBe("BUSINESS");
  });

  it("applies individual limits to an unverified applicant", () => {
    expect(limitsFor({ tier: 1, accountType: "INDIVIDUAL" })).toEqual(TIER_LIMITS[1]);
    expect(limitsFor({ tier: 1, accountType: null })).toEqual(TIER_LIMITS[1]);
  });

  it("does not expose a route that accepts an account type from a client", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "routes", "routes.ts"), "utf8");

    const writes = src.match(/accountType:\s*[^,\n}]+/g) ?? [];
    for (const write of writes) {
      expect(write).not.toMatch(/req\.body|req\.query|req\.params/);
    }
    expect(src).toContain("limitsChanged: false");
  });
});

describe("what 'unlimited' does and does not mean", () => {
  it("lifts all three tier ceilings", () => {
    expect(BUSINESS_LIMITS.perTransaction).toBe(UNLIMITED);
    expect(BUSINESS_LIMITS.daily).toBe(UNLIMITED);
    expect(BUSINESS_LIMITS.balanceCap).toBe(UNLIMITED);
  });

  it("reports no balance cap, so credits are not capped", () => {
    expect(balanceCapFor(1, "BUSINESS")).toBeUndefined();
    expect(balanceCapFor(1, "INDIVIDUAL")).toBe(TIER_LIMITS[1].balanceCap);
  });

  it("still applies the CBN device-change ceiling", () => {
    const inWindow = new Date(Date.now() + 3600_000);
    const r = evaluateSpend({
      tier: 3, accountType: "BUSINESS", amount: CBN_REACTIVATION_DAILY_LIMIT + 1,
      spent: 0, reactivationLimitUntil: inWindow,
    });
    expect(r?.code).toBe("CBN_REACTIVATION_LIMIT");
    expect(r?.limit).toBe(CBN_REACTIVATION_DAILY_LIMIT);
  });

  it("is not consulted by the fraud engine at all", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const engineSrc = fs.readFileSync(path.join(__dirname, "..", "fraud", "engine.ts"), "utf8");
    expect(engineSrc).not.toMatch(/accountType/);
    expect(engineSrc).not.toMatch(/BUSINESS/);
    expect(engineSrc).not.toMatch(/TIER_LIMITS/);
  });

  it("does not stop the wallet running out of money", async () => {
    await setAccountType("BUSINESS");
    await client.exec(`UPDATE wallets SET balance = 500.00 WHERE id = ${WALLET}`);
    await expect(
      testDb.transaction(async (tx) => {
        await assertSpendWithinLimits(tx, { userId: USER, walletId: WALLET, amount: 10_000 });
        const r: any = await tx.execute(
          sql`UPDATE wallets SET balance = balance - 10000 WHERE id = ${WALLET} AND balance >= 10000 RETURNING id`,
        );
        const rows = r.rows ?? r;
        if (!rows.length) throw new Error("Insufficient balance");
      }),
    ).rejects.toThrow(/Insufficient balance/);
  });

  it("never renders an unlimited ceiling as a number or as ∞", () => {
    expect(formatLimit(BUSINESS_LIMITS.daily)).toBe("No limit");
    expect(formatLimit(BUSINESS_LIMITS.daily)).not.toContain("Infinity");
    expect(formatLimit(BUSINESS_LIMITS.daily)).not.toContain("∞");
  });

  it("does not tell a business to upgrade its KYC tier when a limit does bite", () => {
    const inWindow = new Date(Date.now() + 3600_000);
    const r = evaluateSpend({
      tier: 3, accountType: "BUSINESS", amount: 50_000, spent: 0, reactivationLimitUntil: inWindow,
    });
    expect(r?.message).not.toMatch(/Tier \d/);
  });
});

describe("approved business limits", () => {
  it("allows a payment far above the highest individual tier", async () => {
    await setAccountType("BUSINESS");
    const overTier3 = TIER_LIMITS[3].perTransaction * 10;
    expect(await attemptSpend(overTier3)).toBe("ok");
  });

  it("allows a daily total no individual tier could reach", async () => {
    await setAccountType("BUSINESS");
    for (let i = 0; i < 5; i++) {
      expect(await attemptSpend(3_000_000)).toBe("ok");
    }
    const r: any = await client.query(
      `SELECT COALESCE(SUM(amount),0)::float AS t FROM transactions WHERE from_wallet_id = ${WALLET}`,
    );
    expect(r.rows[0].t).toBe(15_000_000);
  });

  it("refuses that same payment as an individual, proving the grant is what changed it", async () => {
    await setAccountType("INDIVIDUAL");
    expect(await attemptSpend(TIER_LIMITS[3].perTransaction * 10)).toBe("limit");
  });

  it("reverts to individual limits on the very next payment after revocation", async () => {
    await setAccountType("BUSINESS");
    expect(await attemptSpend(5_000_000)).toBe("ok");
    await setAccountType("INDIVIDUAL");
    expect(await attemptSpend(5_000_000)).toBe("limit");
  });

  it("uncaps credits to a business wallet", async () => {
    await setAccountType("BUSINESS");
    expect(await balanceCapForWallet(testDb as any, WALLET)).toBeUndefined();
    await setAccountType("INDIVIDUAL");
    expect(await balanceCapForWallet(testDb as any, WALLET)).toBe(TIER_LIMITS[1].balanceCap);
  });
});

describe("the business limit table is labelled for humans", () => {
  it("has a label that reads as an account type, not a tier number", () => {
    expect(BUSINESS_LIMITS.label).toBe("Business Account");
  });
});
