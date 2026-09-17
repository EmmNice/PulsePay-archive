/**
 * Transaction limit tests.
 *
 * Three separable things are under test, and they need different techniques.
 *
 * 1. THE NUMBERS THEMSELVES (pure, no database)
 *    The tier table had drifted across five separate declarations. The values
 *    are asserted literally against the product spec so that any future edit to
 *    `TIER_LIMITS` that contradicts the spec fails here rather than silently
 *    changing what customers can move.
 *
 * 2. THE DAILY-SPEND PREDICATE (real database)
 *    What is being verified IS SQL, so it is executed by a real query planner.
 *    An internal transfer writes two rows that BOTH carry
 *    `from_wallet_id = sender`, so summing on `from_wallet_id` alone charged
 *    every P2P transfer twice to the sender and never once to the recipient. The
 *    negative control runs the OLD predicate over the same rows and asserts that
 *    it does double-count — without it, a test that stopped exercising the scope
 *    would still pass and silently stop protecting anything.
 *
 * 3. RACE SAFETY (real database)
 *    Every limit check used to be a pre-flight read in middleware that committed
 *    nothing. N concurrent requests each read the same "spent so far", each
 *    concluded there was room, and all N went through. The fix moves the binding
 *    check inside the debit transaction, behind a per-user advisory lock.
 *
 *    Scope limit, stated plainly: PGlite is a single-connection Postgres, so it
 *    serialises transactions on its own. These tests therefore prove that the
 *    in-transaction check reads freshly committed state and rejects the overspend
 *    — which is the half that was actually broken — but they do NOT exercise
 *    contention between two real connections. `pg_advisory_xact_lock(hashtext(…))`
 *    is verified to be valid SQL that Postgres accepts (below); its mutual
 *    exclusion under real parallelism is a property of Postgres, not of this
 *    code, and would need a multi-connection server to load-test.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { sql } from "drizzle-orm";

// @workspace/db throws at import unless DATABASE_URL is set, and constructs a
// pg.Pool from it. The pool is never queried — every statement here goes through
// the PGlite handle — but the variable must exist before that module evaluates.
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

const W = 1; // wallet under test
const W_OTHER = 2; // counterparty wallet
const USER = "u1";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      kyc_tier integer NOT NULL DEFAULT 0,
      effective_tier text,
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

// ── 1. The numbers ──────────────────────────────────────────────────────────

describe("the tier table matches the product spec", () => {
  /*
   * These are the figures the business signed off. A change here is a change to what
   * customers are allowed to move, so it should never happen by accident.
   *
   * Tier 2's daily was ₦100,000 and is now ₦200,000, changed deliberately. The old
   * value conflated two different regulated numbers: ₦100,000 is the maximum SINGLE
   * deposit for a tier 2 account, while CBN's revised mobile-money limits put the
   * DAILY cumulative transaction limit at ₦200,000 against the ₦500,000 cumulative
   * balance this table already used. So tier 2 is now the one tier where the
   * per-transaction and daily caps legitimately differ.
   *
   * What it cost while wrong: a Tier 2 customer who had sent ₦100,000 was refused for
   * the rest of the day at half their entitlement, and advised to complete Tier 3
   * verification to unlock a limit that was already theirs.
   */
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
    // Two of the five old copies used Number.MAX_SAFE_INTEGER here, which is not
    // a cap at all — it silently exempted the highest tier from the cap check.
    expect(TIER_LIMITS[3].balanceCap).not.toBe(Number.MAX_SAFE_INTEGER);
    expect(Number.isFinite(TIER_LIMITS[3].balanceCap)).toBe(true);
    expect(balanceCapFor(3)).toBe(5_000_000);
  });

  it("clamps a tier value outside the known range instead of returning undefined", () => {
    // One old copy fell back to `?? 50_000`, a cap belonging to no tier.
    expect(normalizeTier(null)).toBe(0);
    expect(normalizeTier(undefined)).toBe(0);
    expect(normalizeTier(-5)).toBe(0);
    expect(normalizeTier(99)).toBe(3);
    expect(getTierLimits(99).balanceCap).toBe(5_000_000);
    expect(getTierLimits(undefined).balanceCap).toBe(20_000);
  });
});

describe("per-transaction ceiling", () => {
  // This did not exist anywhere before. A Tier 1 customer with an empty ledger
  // could previously move their entire daily allowance in one shot, but nothing
  // stopped a single request larger than the tier's stated single-spend limit.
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
    // Tier 2's daily is ₦200,000, so the breach point moved with it.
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
    // The old code did `inWindow ? 20_000 : tierLimit`, which RAISED Tier 0's
    // daily allowance from ₦3,000 to ₦20,000 — the device-change rule made a
    // barely-verified account almost seven times more capable.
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
    // Upgrading KYC does not lift the device-change ceiling, so suggesting it
    // would send the customer somewhere that cannot help them.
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

// ── 2. The daily-spend predicate, against a real planner ────────────────────

describe("daily spend measurement", () => {
  it("counts an internal transfer once against the sender and not at all against the recipient", async () => {
    // Both legs carry from_wallet_id = sender. This is the defect.
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, status)
      VALUES (${W}, ${W_OTHER}, 5000.00, 'transfer_out', 'DEBIT',  'completed'),
             (${W}, ${W_OTHER}, 5000.00, 'transfer_in',  'CREDIT', 'completed');
    `);
    expect(await sumDailySpend(testDb as any, W)).toBe(5000);
    expect(await sumDailySpend(testDb as any, W_OTHER)).toBe(0);
  });

  it("NEGATIVE CONTROL: the old from_wallet_id-only sum double-counts it", async () => {
    // If this ever stops double-counting, the predicate above is no longer
    // testing anything and this file has quietly stopped protecting the limit.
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

  it("ignores rows that are not completed", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, amount, type, status)
      VALUES (${W}, 9000.00, 'airtime', 'pending'),
             (${W}, 9000.00, 'airtime', 'failed'),
             (${W}, 100.00,  'airtime', 'completed');
    `);
    expect(await sumDailySpend(testDb as any, W)).toBe(100);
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

// ── 3. Race safety ──────────────────────────────────────────────────────────

/**
 * A debit shaped like the real transfer routes: binding limit check and balance
 * mutation inside ONE transaction.
 */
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
    // Cheap, but the alternative is discovering at runtime that the lock
    // statement itself throws, in which case every debit fails closed.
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
    // Tier 1 = ₦50,000/day. Ten simultaneous ₦10,000 debits are fired; at most
    // five can legitimately land. Before the in-transaction re-check, the
    // pre-flight middleware read 0 spent for all ten and all ten proceeded.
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
    // This reproduces the old behaviour exactly: read the total, decide, then
    // debit in a separate transaction. It must overspend, otherwise the test
    // above is not demonstrating anything.
    const preflightThenDebit = async (amount: number) => {
      const spent = await sumDailySpend(testDb as any, W); // committed read, outside any tx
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
    expect(await completedSpend()).toBe(100_000); // double the Tier 1 daily limit
  });

  it("re-reads the tier inside the transaction, so a downgrade takes effect immediately", async () => {
    // The middleware may have read Tier 3 microseconds before compliance
    // downgraded the account. The binding check must use current state.
    await client.exec(`UPDATE users SET kyc_tier = 3 WHERE id = '${USER}'`);
    expect(await attemptSpend(200_000)).toBe("ok");
    await client.exec(`UPDATE users SET kyc_tier = 1 WHERE id = '${USER}'`);
    expect(await attemptSpend(10_000)).toBe("limit");
  });

  it("enforces an ADMIN tier downgrade on the very next debit", async () => {
    /*
     * The tier system's central promise, tested where it has to be true: the binding check inside the
     * debit transaction, not the pre-flight middleware that commits nothing.
     *
     * `kyc_tier` stays 3 throughout — no provider was called and the provider's fact did not change.
     * Only `effective_tier` moves. A ₦200,000 transfer that was allowed one statement earlier is
     * refused, because Tier 2 permits ₦100,000 per transaction. If this passes at Tier 2 while the
     * screens say Tier 2, the downgrade is decoration.
     */
    await client.exec(
      `UPDATE users SET kyc_tier = 3, effective_tier = NULL WHERE id = '${USER}'`,
    );
    expect(await attemptSpend(200_000)).toBe("ok");

    await client.exec(`UPDATE users SET effective_tier = 'TIER_2' WHERE id = '${USER}'`);
    expect(await attemptSpend(200_000)).toBe("limit");

    /*
     * And the tier below the ceiling still works — a downgrade restricts, it does not freeze.
     *
     * The window is cleared first because the ₦200,000 above committed and Tier 2's DAILY limit is
     * also ₦200,000, so a second spend of any size would be refused for having already spent the
     * day — a true refusal, but not the one under test. Without this the assertion would have passed
     * for the wrong reason in the downgrade direction and failed for the wrong reason here.
     */
    await client.exec(`DELETE FROM transactions WHERE from_wallet_id = ${W}`);
    expect(await attemptSpend(90_000)).toBe("ok");
  });

  it("enforces an ADMIN promotion to Premium on the very next debit", async () => {
    /*
     * The other direction, and the one a customer notices instantly. ₦2,500,000 is above Tier 3's
     * ₦2,000,000 per-transaction ceiling and inside Premium's ₦5,000,000. The provider column still
     * reads 2, which is the proof that no 9PSB call was needed to make this true.
     */
    await client.exec(
      `UPDATE users SET kyc_tier = 2, effective_tier = NULL WHERE id = '${USER}'`,
    );
    expect(await attemptSpend(2_500_000)).toBe("limit");

    await client.exec(`UPDATE users SET effective_tier = 'TIER_3_PREMIUM' WHERE id = '${USER}'`);
    expect(await attemptSpend(2_500_000)).toBe("ok");
    const stillTwo: any = await client.query(
      `SELECT kyc_tier FROM users WHERE id = '${USER}'`,
    );
    expect(stillTwo.rows[0].kyc_tier).toBe(2);
  });

  it("survives repeated tier changes without any state accumulating", async () => {
    /*
     * A tier change writes one column and reads it fresh every time, so up-and-down-and-up must leave
     * no residue. This is the shape of bug a design with a separate add-on produces: something is
     * created on the way up and not cleaned on the way down, and the third transition behaves unlike
     * the first. Asserted at the ceiling, where an off-by-one tier would show.
     */
    for (const [code, allowed, refused] of [
      ["TIER_3_PREMIUM", 2_500_000, 5_000_001],
      ["TIER_2", 90_000, 200_000],
      ["TIER_3_PREMIUM", 2_500_000, 5_000_001],
      ["TIER_1", 40_000, 60_000],
      ["TIER_3_PREMIUM", 2_500_000, 5_000_001],
    ] as const) {
      await client.exec(
        `UPDATE users SET effective_tier = '${code}' WHERE id = '${USER}';
         DELETE FROM transactions WHERE from_wallet_id = ${W};`,
      );
      expect(await attemptSpend(refused), `${code} must refuse ${refused}`).toBe("limit");
      await client.exec(`DELETE FROM transactions WHERE from_wallet_id = ${W}`);
      expect(await attemptSpend(allowed), `${code} must allow ${allowed}`).toBe("ok");
    }
  });

  it("does not let a Premium tier walk through a PND restriction", async () => {
    /*
     * Tiers decide HOW MUCH. Restrictions decide WHETHER. Premium is the highest tier in the system,
     * so it is the one most likely to be handed an accidental bypass — and a compliance freeze that the
     * top tier ignores is the worst possible version of that mistake.
     */
    await client.exec(
      `UPDATE users SET effective_tier = 'TIER_3_PREMIUM', pnd_restricted_at = now() WHERE id = '${USER}'`,
    );
    expect(await attemptSpend(1_000)).toBe("limit");
    await client.exec(`UPDATE users SET pnd_restricted_at = NULL WHERE id = '${USER}'`);
  });

  it("enforces the per-transaction ceiling inside the transaction too", async () => {
    expect(await attemptSpend(50_001)).toBe("limit");
    expect(await completedSpend()).toBe(0);
  });
});
