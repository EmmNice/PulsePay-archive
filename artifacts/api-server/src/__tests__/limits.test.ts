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
  TIER_LIMITS,
  CBN_REACTIVATION_DAILY_LIMIT,
  evaluateSpend,
  normalizeTier,
  getTierLimits,
  balanceCapFor,
  formatLimit,
  sumDailySpend,
  assertSpendWithinLimits,
  LimitExceededError,
} = await import("../limits");

const W = 1;
const W_OTHER = 2;
const USER = "u1";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (security_restriction text, duress_pin_hash text, 
      id text PRIMARY KEY,
      kyc_tier integer NOT NULL DEFAULT 0,
      -- assertSpendWithinLimits reads this to decide whether business (unlimited)
      -- limits apply. Defaults to INDIVIDUAL, so every case here is tier-limited.
      account_type text NOT NULL DEFAULT 'INDIVIDUAL',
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
    DELETE FROM transactions;
    DELETE FROM wallets;
    DELETE FROM users;
    INSERT INTO users (id, kyc_tier) VALUES ('${USER}', 1), ('u2', 1);
    INSERT INTO wallets (id, user_id, balance) VALUES (${W}, '${USER}', 1000000.00), (${W_OTHER}, 'u2', 0);
    SELECT setval('wallets_id_seq', 2);
  `);
});

afterAll(async () => {
  await client.close();
});

describe("the tier table matches the product spec", () => {
  it.each([
    [0, 3_000, 3_000, 20_000],
    [1, 50_000, 50_000, 300_000],
    [2, 100_000, 200_000, 500_000],
    [3, 2_000_000, 2_000_000, 5_000_000],
  ])("tier %i: per-txn %i, daily %i, balance cap %i", (tier, perTxn, daily, cap) => {
    const t = TIER_LIMITS[tier as 0 | 1 | 2 | 3];
    expect(t.perTransaction).toBe(perTxn);
    expect(t.daily).toBe(daily);
    expect(t.balanceCap).toBe(cap);
  });

  it("no longer treats Tier 3 as having an unlimited balance", () => {
    expect(TIER_LIMITS[3].balanceCap).not.toBe(Number.MAX_SAFE_INTEGER);
    expect(Number.isFinite(TIER_LIMITS[3].balanceCap)).toBe(true);
    expect(balanceCapFor(3)).toBe(5_000_000);
  });

  it("clamps a tier value outside the known range instead of returning undefined", () => {
    expect(normalizeTier(null)).toBe(0);
    expect(normalizeTier(undefined)).toBe(0);
    expect(normalizeTier(-5)).toBe(0);
    expect(normalizeTier(99)).toBe(3);
    expect(getTierLimits(99).balanceCap).toBe(5_000_000);
    expect(getTierLimits(undefined).balanceCap).toBe(20_000);
  });
});

describe("per-transaction ceiling", () => {
  it("rejects a single spend above the tier ceiling", () => {
    const r = evaluateSpend({ tier: 1, amount: 50_001, spent: 0 });
    expect(r?.code).toBe("KYC_PER_TRANSACTION_LIMIT_EXCEEDED");
    expect(r?.limit).toBe(50_000);
  });

  it("allows a spend exactly at the ceiling", () => {
    expect(evaluateSpend({ tier: 1, amount: 50_000, spent: 0 })).toBeNull();
  });

  it("names the next tier in the message, but not at the top tier", () => {
    expect(evaluateSpend({ tier: 1, amount: 60_000, spent: 0 })?.message).toContain("Tier 2");
    expect(evaluateSpend({ tier: 3, amount: 3_000_000, spent: 0 })?.message).not.toContain("Tier 4");
  });
});

describe("rolling daily ceiling", () => {
  it("rejects when prior spend plus this amount would breach it", () => {
    const r = evaluateSpend({ tier: 2, amount: 30_000, spent: 180_000 });
    expect(r?.code).toBe("KYC_DAILY_LIMIT_EXCEEDED");
    expect(r?.remaining).toBe(20_000);
  });

  it("allows a spend that lands exactly on the ceiling", () => {
    expect(evaluateSpend({ tier: 2, amount: 20_000, spent: 80_000 })).toBeNull();
  });

  it("reports remaining as 0 rather than a negative number", () => {
    const r = evaluateSpend({ tier: 1, amount: 100, spent: 60_000 });
    expect(r?.remaining).toBe(0);
  });
});

describe("CBN device-change window", () => {
  const future = new Date(Date.now() + 60 * 60 * 1000);
  const past = new Date(Date.now() - 60 * 60 * 1000);

  it("applies the ₦20,000 ceiling to a tier that is normally higher", () => {
    const r = evaluateSpend({ tier: 3, amount: 25_000, spent: 0, reactivationLimitUntil: future });
    expect(r?.code).toBe("CBN_REACTIVATION_LIMIT");
    expect(r?.limit).toBe(CBN_REACTIVATION_DAILY_LIMIT);
  });

  it("does NOT raise the limit for a tier that is already stricter", () => {
    const r = evaluateSpend({ tier: 0, amount: 10_000, spent: 0, reactivationLimitUntil: future });
    expect(r).not.toBeNull();
    expect(r?.limit).toBe(3_000);
  });

  it("stops applying once the window has passed", () => {
    expect(
      evaluateSpend({ tier: 3, amount: 25_000, spent: 0, reactivationLimitUntil: past }),
    ).toBeNull();
  });

  it("does not advertise a tier upgrade as the fix for a CBN block", () => {
    const r = evaluateSpend({ tier: 1, amount: 100, spent: 19_950, reactivationLimitUntil: future });
    expect(r?.code).toBe("CBN_REACTIVATION_LIMIT");
    expect(r?.message).not.toContain("Tier 2");
  });
});

describe("limit formatting", () => {
  it("renders an uncapped limit as words, never as ∞ or a raw float", () => {
    expect(formatLimit(Number.POSITIVE_INFINITY)).toBe("No limit");
    expect(formatLimit(50_000)).toBe("₦50,000");
  });
});

describe("daily spend measurement", () => {
  it("counts an internal transfer once against the sender and not at all against the recipient", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, status)
      VALUES (${W}, ${W_OTHER}, 5000.00, 'transfer_out', 'DEBIT',  'completed'),
             (${W}, ${W_OTHER}, 5000.00, 'transfer_in',  'CREDIT', 'completed');
    `);
    expect(await sumDailySpend(testDb as any, W)).toBe(5000);
    expect(await sumDailySpend(testDb as any, W_OTHER)).toBe(0);
  });

  it("NEGATIVE CONTROL: the old from_wallet_id-only sum double-counts it", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, status)
      VALUES (${W}, ${W_OTHER}, 5000.00, 'transfer_out', 'DEBIT',  'completed'),
             (${W}, ${W_OTHER}, 5000.00, 'transfer_in',  'CREDIT', 'completed');
    `);
    const old: any = await client.query(
      `SELECT coalesce(sum(amount),0)::float AS total FROM transactions
       WHERE from_wallet_id = ${W} AND status = 'completed'`,
    );
    expect(old.rows[0].total).toBe(10000);
    expect(await sumDailySpend(testDb as any, W)).toBe(5000);
  });

  it("counts ordinary single-sided debits", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, amount, type, direction, status)
      VALUES (${W}, 500.00, 'airtime', 'DEBIT', 'completed'),
             (${W}, 250.00, 'electricity', 'DEBIT', 'completed');
    `);
    expect(await sumDailySpend(testDb as any, W)).toBe(750);
  });

  it("counts money in flight (pending, processing) and ignores money that came back (failed, refunded, cancelled, abandoned)", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, amount, type, status)
      VALUES (${W}, 9000.00, 'bank_transfer', 'pending'),
             (${W}, 400.00,  'airtime', 'processing'),
             (${W}, 9000.00, 'airtime', 'failed'),
             (${W}, 9000.00, 'airtime', 'refunded'),
             (${W}, 9000.00, 'airtime', 'cancelled'),
             (${W}, 9000.00, 'airtime', 'abandoned'),
             (${W}, 100.00,  'airtime', 'completed');
    `);
    expect(await sumDailySpend(testDb as any, W)).toBe(9500);
  });

  it("the binding check refuses a transfer once unconfirmed transfers already fill the daily cap", async () => {
    const sendPending = async (amount: number): Promise<"ok" | "limit"> => {
      try {
        await testDb.transaction(async (tx) => {
          await assertSpendWithinLimits(tx, { userId: USER, walletId: W, amount });
          await tx.execute(
            sql`INSERT INTO transactions (from_wallet_id, amount, type, direction, status)
                VALUES (${W}, ${amount}, 'bank_transfer', 'DEBIT', 'pending')`,
          );
        });
        return "ok";
      } catch (e) {
        if (e instanceof LimitExceededError) return "limit";
        throw e;
      }
    };

    const daily = TIER_LIMITS[1].daily;
    const results: Array<"ok" | "limit"> = [];
    for (let i = 0; i < 8; i += 1) results.push(await sendPending(10_000));

    expect(results.filter((r) => r === "ok")).toHaveLength(daily / 10_000);
    expect(results.slice(daily / 10_000).every((r) => r === "limit")).toBe(true);
    expect(await sumDailySpend(testDb as any, W)).toBe(daily);
  });

  it("ignores rows older than the rolling 24-hour window", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, amount, type, status, created_at)
      VALUES (${W}, 40000.00, 'airtime', 'completed', now() - interval '25 hours'),
             (${W}, 1000.00,  'airtime', 'completed', now() - interval '23 hours');
    `);
    expect(await sumDailySpend(testDb as any, W)).toBe(1000);
  });
});

async function attemptSpend(amount: number): Promise<"ok" | "limit"> {
  try {
    await testDb.transaction(async (tx) => {
      await assertSpendWithinLimits(tx, { userId: USER, walletId: W, amount });
      await tx.execute(
        sql`UPDATE wallets SET balance = balance - ${amount} WHERE id = ${W}`,
      );
      await tx.execute(
        sql`INSERT INTO transactions (from_wallet_id, amount, type, direction, status)
            VALUES (${W}, ${amount}, 'airtime', 'DEBIT', 'completed')`,
      );
    });
    return "ok";
  } catch (e) {
    if (e instanceof LimitExceededError) return "limit";
    throw e;
  }
}

async function completedSpend(): Promise<number> {
  const r: any = await client.query(
    `SELECT coalesce(sum(amount),0)::float AS t FROM transactions
     WHERE from_wallet_id = ${W} AND type <> 'transfer_in' AND status = 'completed'`,
  );
  return r.rows[0].t;
}

describe("the advisory lock is real SQL", () => {
  it("Postgres accepts pg_advisory_xact_lock(hashtext(...)) as used in production", async () => {
    await expect(
      testDb.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"spend:" + USER}))`);
        return true;
      }),
    ).resolves.toBe(true);
  });
});

describe("concurrent spends cannot exceed the daily limit", () => {
  it("admits only as many parallel debits as the limit affords", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => attemptSpend(10_000)));

    const ok = results.filter((r) => r === "ok").length;
    const blocked = results.filter((r) => r === "limit").length;

    expect(ok).toBe(5);
    expect(blocked).toBe(5);
    expect(await completedSpend()).toBe(50_000);
  });

  it("never lets the committed total exceed the limit, at any parallelism", async () => {
    const results = await Promise.all([
      attemptSpend(30_000),
      attemptSpend(30_000),
      attemptSpend(30_000),
    ]);
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(await completedSpend()).toBe(30_000);
    expect(await completedSpend()).toBeLessThanOrEqual(TIER_LIMITS[1].daily);
  });

  it("NEGATIVE CONTROL: a pre-flight-only check lets every parallel request through", async () => {
    const preflightThenDebit = async (amount: number) => {
      const spent = await sumDailySpend(testDb as any, W);
      const rejection = evaluateSpend({ tier: 1, amount, spent });
      if (rejection) return "limit";
      await testDb.transaction(async (tx) => {
        await tx.execute(
          sql`INSERT INTO transactions (from_wallet_id, amount, type, direction, status)
              VALUES (${W}, ${amount}, 'airtime', 'DEBIT', 'completed')`,
        );
      });
      return "ok";
    };

    const results = await Promise.all(
      Array.from({ length: 10 }, () => preflightThenDebit(10_000)),
    );
    expect(results.filter((r) => r === "ok").length).toBe(10);
    expect(await completedSpend()).toBe(100_000);
  });

  it("re-reads the tier inside the transaction, so a downgrade takes effect immediately", async () => {
    await client.exec(`UPDATE users SET kyc_tier = 3 WHERE id = '${USER}'`);
    expect(await attemptSpend(200_000)).toBe("ok");
    await client.exec(`UPDATE users SET kyc_tier = 1 WHERE id = '${USER}'`);
    expect(await attemptSpend(10_000)).toBe("limit");
  });

  it("enforces the per-transaction ceiling inside the transaction too", async () => {
    expect(await attemptSpend(50_001)).toBe("limit");
    expect(await completedSpend()).toBe(0);
  });
});
