/**
 * The four restrictions that can stop money leaving an account, and the one place
 * they are all decided.
 *
 *   1. **PIN restriction** — four wrong PINs pauses money-out for 24 hours. Sign-in,
 *      balances and history stay available.
 *   2. **Cool-off hold** — 12 hours after a PIN change, PIN reset, password change or
 *      phone-number change.
 *   3. **Velocity** — frequency and short-window volume caps per tier.
 *   4. The existing tier ceilings and the CBN device-change cap, which must keep
 *      working unchanged.
 *
 * ## Why they all live in evaluateSpend
 *
 * Because `evaluateSpend` is the only limit logic that runs BOTH in the pre-flight
 * middleware and again inside the debit transaction, under a per-user advisory lock.
 * A restriction checked anywhere else can be outrun by a request that was already past
 * the check when the restriction was applied, and can be forgotten by the next money
 * route somebody adds. The in-transaction tests below are the ones that prove it.
 *
 * ## Ordering
 *
 * Restrictions are evaluated before the amount ceilings, because they are categorical:
 * while one is in force the answer is no regardless of the amount, and quoting a daily
 * limit to a restricted customer answers a question they did not ask.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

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
  TIER_VELOCITY,
  BUSINESS_VELOCITY,
  LimitExceededError,
  assertSpendWithinLimits,
  evaluateSpend,
  measureVelocity,
  rolling1hStart,
  rolling24hStart,
  velocityFor,
} = await import("../limits");
const {
  TRANSFER_HOLD_DURATION_MS,
  TRANSFER_HOLD_REASON,
  applyTransferHold,
  clearTransferHold,
  evaluateTransferHold,
  transferHoldFor,
} = await import("../transferHold");

const USER = "u1";
const NOW = new Date("2026-03-10T12:00:00.000Z");

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      kyc_tier integer NOT NULL DEFAULT 1,
      effective_tier text,
      account_type text NOT NULL DEFAULT 'INDIVIDUAL',
      reactivation_limit_until timestamp,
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
    CREATE TABLE security_events (
      id serial PRIMARY KEY,
      type text NOT NULL,
      severity text NOT NULL,
      user_id varchar,
      ip_address text,
      details text,
      endpoint text,
      acknowledged_at timestamp,
      acknowledged_by varchar,
      acknowledged_note text,
      created_at timestamp DEFAULT now()
    );
  `);
});

let walletId: number;

beforeEach(async () => {
  await client.exec(`
    DELETE FROM security_events; DELETE FROM transactions;
    DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id, kyc_tier) VALUES ('${USER}', 1);
  `);
  const w: any = await client.query(
    `INSERT INTO wallets (user_id, balance) VALUES ('${USER}', '500000.00') RETURNING id`,
  );
  walletId = w.rows[0].id;
});

afterAll(async () => {
  await client.close();
});

/** Base context that is allowed, so each test changes exactly one thing. */
function ctx(overrides: Record<string, unknown> = {}) {
  return { tier: 1 as const, amount: 1_000, spent: 0, now: NOW, ...overrides };
}

async function addPayments(count: number, amount: number, minutesAgo = 5): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await client.query(
      `INSERT INTO transactions (from_wallet_id, amount, type, status, created_at)
         VALUES ($1, $2, 'transfer', 'completed', $3)`,
      [walletId, amount.toFixed(2), new Date(NOW.getTime() - minutesAgo * 60_000).toISOString()],
    );
  }
}

async function userRow(): Promise<any> {
  const r: any = await client.query(`SELECT * FROM users WHERE id = '${USER}'`);
  return r.rows[0];
}

// ─────────────────────────────────────────────────────────────────────────────
describe("PIN restriction: money out is paused, the account is not", () => {
  it("refuses a debit while the restriction is in force", () => {
    const rejection = evaluateSpend(
      ctx({ transfersRestrictedUntil: new Date(NOW.getTime() + 3 * 3_600_000) }),
    );
    expect(rejection?.code).toBe("TRANSFERS_RESTRICTED");
    expect(rejection?.retryAt).toBeInstanceOf(Date);
  });

  it("tells the customer they can still sign in and check their balance", () => {
    /*
     * The old copy said "your account is locked... contact support to unlock", which
     * was wrong twice: sign-in was never affected, and the restriction lifts by itself.
     * Customers contacted support because of the wording, not the restriction.
     */
    const rejection = evaluateSpend(
      ctx({ transfersRestrictedUntil: new Date(NOW.getTime() + 3 * 3_600_000) }),
    );
    expect(rejection!.message).toMatch(/sign in/i);
    expect(rejection!.message).toMatch(/balance/i);
    expect(rejection!.message).not.toMatch(/contact support/i);
  });

  it("counts down in hours", () => {
    const rejection = evaluateSpend(
      ctx({ transfersRestrictedUntil: new Date(NOW.getTime() + 5 * 3_600_000) }),
    );
    expect(rejection!.message).toContain("5 more hours");
  });

  it("allows the debit once the restriction has lapsed", () => {
    expect(
      evaluateSpend(ctx({ transfersRestrictedUntil: new Date(NOW.getTime() - 1000) })),
    ).toBeNull();
  });

  it("refuses indefinitely for an administrative lock, and points at support", () => {
    const rejection = evaluateSpend(ctx({ isManuallyLocked: true }));
    expect(rejection?.code).toBe("TRANSFERS_RESTRICTED");
    expect(rejection!.message).toMatch(/contact support/i);
    // No retryAt: there is no time at which this lifts on its own.
    expect(rejection!.retryAt).toBeUndefined();
  });

  it("is enforced inside the debit transaction, not only in middleware", async () => {
    await client.query(
      `UPDATE users SET account_locked_until = $1 WHERE id = '${USER}'`,
      [new Date(NOW.getTime() + 3_600_000).toISOString()],
    );

    await expect(
      testDb.transaction(async (tx) =>
        assertSpendWithinLimits(tx, { userId: USER, walletId, amount: 1_000, now: NOW }),
      ),
    ).rejects.toThrow(LimitExceededError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("cool-off hold after a sensitive credential change", () => {
  it("holds for 12 hours", () => {
    expect(TRANSFER_HOLD_DURATION_MS).toBe(12 * 60 * 60 * 1000);
  });

  it("refuses a transfer and explains which change caused it", () => {
    const rejection = evaluateSpend(
      ctx({
        transferHoldUntil: new Date(NOW.getTime() + 6 * 3_600_000),
        transferHoldReason: TRANSFER_HOLD_REASON.PIN_RESET,
      }),
    );
    expect(rejection?.code).toBe("TRANSFER_HOLD_ACTIVE");
    expect(rejection!.message).toMatch(/PIN was reset/i);
    // Says what still works, so it reads as a security measure and not an outage.
    expect(rejection!.message).toMatch(/still receive money, pay bills/i);
  });

  it("names each reason correctly", () => {
    for (const [reason, expected] of [
      [TRANSFER_HOLD_REASON.PIN_CHANGED, /PIN was changed/i],
      [TRANSFER_HOLD_REASON.PASSWORD_CHANGED, /password was changed/i],
      [TRANSFER_HOLD_REASON.PHONE_CHANGED, /phone number was changed/i],
    ] as const) {
      const state = evaluateTransferHold(
        { transferHoldUntil: new Date(NOW.getTime() + 3_600_000), transferHoldReason: reason },
        NOW,
      );
      expect(state.message).toMatch(expected);
    }
  });

  it("falls back to neutral wording for an unrecognised reason", () => {
    const state = evaluateTransferHold(
      { transferHoldUntil: new Date(NOW.getTime() + 3_600_000), transferHoldReason: "SOMETHING_NEW" },
      NOW,
    );
    expect(state.held).toBe(true);
    expect(state.message).toMatch(/security details were changed/i);
  });

  it("is not held once the window passes", () => {
    const state = evaluateTransferHold(
      { transferHoldUntil: new Date(NOW.getTime() - 1000), transferHoldReason: "PIN_RESET" },
      NOW,
    );
    expect(state.held).toBe(false);
    expect(state.message).toBeNull();
  });

  it("EXTENDS an existing hold and never shortens it", async () => {
    /*
     * Two credential changes in quick succession is a more suspicious pattern than
     * one, so the second must not be able to end the first one's window early — which
     * is exactly what a plain overwrite would do if the second hold were shorter, and
     * what a race between two changes could do either way.
     */
    const far = new Date(Date.now() + 20 * 3_600_000);
    await client.query(`UPDATE users SET transfer_hold_until = $1 WHERE id = '${USER}'`, [
      far.toISOString(),
    ]);

    const effective = await applyTransferHold(USER, TRANSFER_HOLD_REASON.PIN_CHANGED);

    expect(effective.getTime()).toBe(far.getTime());
    expect(new Date((await userRow()).transfer_hold_until).getTime()).toBe(far.getTime());
  });

  it("applies a hold where none existed", async () => {
    const until = await applyTransferHold(USER, TRANSFER_HOLD_REASON.PASSWORD_CHANGED);
    const hours = (until.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(11.9);
    expect((await userRow()).transfer_hold_reason).toBe("PASSWORD_CHANGED");
  });

  it("records a security event when applied", async () => {
    await applyTransferHold(USER, TRANSFER_HOLD_REASON.PHONE_CHANGED);
    const events: any = await client.query(
      `SELECT * FROM security_events WHERE type = 'transfer_hold_applied'`,
    );
    expect(events.rows).toHaveLength(1);
  });

  it("is readable for one customer, and clearable administratively", async () => {
    await applyTransferHold(USER, TRANSFER_HOLD_REASON.PIN_RESET);
    expect((await transferHoldFor(USER)).held).toBe(true);
    await clearTransferHold(USER);
    expect((await transferHoldFor(USER)).held).toBe(false);
  });

  it("is enforced inside the debit transaction", async () => {
    await applyTransferHold(USER, TRANSFER_HOLD_REASON.PIN_CHANGED);

    await expect(
      testDb.transaction(async (tx) =>
        assertSpendWithinLimits(tx, { userId: USER, walletId, amount: 500, now: new Date() }),
      ),
    ).rejects.toThrow(LimitExceededError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("velocity caps", () => {
  it("refuses once the hourly payment count is reached", () => {
    const limits = TIER_VELOCITY[1];
    const rejection = evaluateSpend(
      ctx({ hourly: { count: limits.hourlyCount, amount: 0 } }),
    );
    expect(rejection?.code).toBe("VELOCITY_HOURLY_COUNT_EXCEEDED");
    expect(rejection?.limit).toBe(limits.hourlyCount);
  });

  it("allows the payment one below the count cap", () => {
    const limits = TIER_VELOCITY[1];
    expect(evaluateSpend(ctx({ hourly: { count: limits.hourlyCount - 1, amount: 0 } }))).toBeNull();
  });

  it("refuses when the hourly amount would be exceeded, and reports what is left", () => {
    const limits = TIER_VELOCITY[1];
    const alreadyMoved = limits.hourlyAmount - 500;
    const rejection = evaluateSpend(
      ctx({ amount: 1_000, hourly: { count: 1, amount: alreadyMoved } }),
    );
    expect(rejection?.code).toBe("VELOCITY_HOURLY_AMOUNT_EXCEEDED");
    expect(rejection?.remaining).toBe(500);
  });

  it("refuses once the daily payment count is reached", () => {
    const limits = TIER_VELOCITY[1];
    const rejection = evaluateSpend(ctx({ dailyCount: limits.dailyCount }));
    expect(rejection?.code).toBe("VELOCITY_DAILY_COUNT_EXCEEDED");
  });

  it("scales with the tier", () => {
    // A higher tier is trusted with more movement per hour, in both dimensions.
    expect(TIER_VELOCITY[3].hourlyCount).toBeGreaterThan(TIER_VELOCITY[0].hourlyCount);
    expect(TIER_VELOCITY[3].hourlyAmount).toBeGreaterThan(TIER_VELOCITY[1].hourlyAmount);
  });

  it("gives a verified business frequency caps but no amount ceiling", () => {
    /*
     * "Unlimited" for a business has always meant transaction SIZE. An unbounded rate
     * is a compromised integration draining a corporate wallet, so the count caps
     * still apply — set far above plausible manual use.
     */
    const business = velocityFor({ tier: 1, accountType: "BUSINESS" });
    expect(business).toBe(BUSINESS_VELOCITY);
    expect(Number.isFinite(business.hourlyAmount)).toBe(false);
    expect(business.hourlyCount).toBeGreaterThan(TIER_VELOCITY[3].hourlyCount);

    // A very large amount passes the volume test…
    expect(
      evaluateSpend(
        ctx({ accountType: "BUSINESS", amount: 50_000_000, hourly: { count: 1, amount: 90_000_000 } }),
      ),
    ).toBeNull();
    // …but the frequency cap still binds.
    expect(
      evaluateSpend(
        ctx({ accountType: "BUSINESS", hourly: { count: BUSINESS_VELOCITY.hourlyCount, amount: 0 } }),
      ),
    ).toMatchObject({ code: "VELOCITY_HOURLY_COUNT_EXCEEDED" });
  });

  it("is skipped entirely when no measurement is supplied", () => {
    // Callers that cannot measure (a server-priced route with no amount yet) must not
    // be refused by a check that had no data.
    expect(evaluateSpend(ctx({ hourly: undefined, dailyCount: undefined }))).toBeNull();
  });

  it("measures the same rows the daily spend scope counts", async () => {
    await addPayments(3, 1_000, 5);
    // An older payment outside the hour window.
    await addPayments(2, 1_000, 120);

    const hourly = await measureVelocity(testDb, walletId, rolling1hStart(NOW));
    const daily = await measureVelocity(testDb, walletId, rolling24hStart(NOW));

    expect(hourly.count).toBe(3);
    expect(hourly.amount).toBe(3_000);
    expect(daily.count).toBe(5);
  });

  it("excludes the transfer_in leg, so a P2P transfer is not counted twice", async () => {
    /*
     * Both legs of an internal transfer carry from_wallet_id = sender. Counting them
     * both would halve the sender's effective velocity budget for no reason.
     */
    await client.query(
      `INSERT INTO transactions (from_wallet_id, amount, type, status, created_at)
         VALUES ($1, '1000.00', 'transfer_in', 'completed', $2)`,
      [walletId, new Date(NOW.getTime() - 60_000).toISOString()],
    );
    const hourly = await measureVelocity(testDb, walletId, rolling1hStart(NOW));
    expect(hourly.count).toBe(0);
  });

  it("is enforced inside the debit transaction", async () => {
    await addPayments(TIER_VELOCITY[1].hourlyCount, 10, 1);

    await expect(
      testDb.transaction(async (tx) =>
        assertSpendWithinLimits(tx, { userId: USER, walletId, amount: 10, now: NOW }),
      ),
    ).rejects.toThrow(LimitExceededError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("ordering and non-interference", () => {
  it("reports the PIN restriction ahead of an amount problem", () => {
    // Both would refuse. The customer needs to hear the one that explains why no
    // amount would work.
    const rejection = evaluateSpend(
      ctx({
        amount: 10_000_000,
        transfersRestrictedUntil: new Date(NOW.getTime() + 3_600_000),
      }),
    );
    expect(rejection?.code).toBe("TRANSFERS_RESTRICTED");
  });

  it("reports the hold ahead of a velocity problem", () => {
    const rejection = evaluateSpend(
      ctx({
        transferHoldUntil: new Date(NOW.getTime() + 3_600_000),
        transferHoldReason: "PIN_RESET",
        hourly: { count: 999, amount: 0 },
      }),
    );
    expect(rejection?.code).toBe("TRANSFER_HOLD_ACTIVE");
  });

  it("still enforces the existing tier ceilings", () => {
    // Regression guard: the new restrictions must not have displaced the old limits.
    expect(evaluateSpend(ctx({ tier: 1, amount: 60_000 }))?.code).toBe(
      "KYC_PER_TRANSACTION_LIMIT_EXCEEDED",
    );
    expect(evaluateSpend(ctx({ tier: 1, amount: 10_000, spent: 45_000 }))?.code).toBe(
      "KYC_DAILY_LIMIT_EXCEEDED",
    );
  });

  it("still enforces the CBN device-change cap", () => {
    const rejection = evaluateSpend(
      ctx({ tier: 3, amount: 30_000, reactivationLimitUntil: new Date(NOW.getTime() + 3_600_000) }),
    );
    expect(rejection?.code).toBe("CBN_REACTIVATION_LIMIT");
  });

  it("permits an ordinary payment when nothing is in force", () => {
    expect(
      evaluateSpend(ctx({ amount: 5_000, spent: 1_000, hourly: { count: 2, amount: 3_000 }, dailyCount: 4 })),
    ).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("these messages have to survive the client's error classifier", () => {
  /**
   * The web app's `toUserMessage` replaces any message longer than 180 characters with a
   * generic fallback, on the assumption that a long message is a leaked internal error.
   * That is correct for a Postgres error and wrong for these, which are the only place a
   * customer learns how many hours a restriction has left or which credential change
   * caused a hold.
   *
   * The TRANSFERS_RESTRICTED message was 185 characters when first written and would
   * have been silently swallowed — the customer would have seen "We could not complete
   * that just now" with no way to find out why, and nothing would have failed. Hence a
   * budget asserted here, where the string lives, with margin for the longest
   * substitution.
   */
  const CLIENT_REPLACEMENT_THRESHOLD = 180;
  const BUDGET = 178;

  /** Longest plausible values: a two-digit hour count and the longest hold reason. */
  const worstCases: { name: string; message: string }[] = [
    {
      name: "TRANSFERS_RESTRICTED",
      message: evaluateSpend(
        ctx({ transfersRestrictedUntil: new Date(NOW.getTime() + 24 * 3_600_000) }),
      )!.message,
    },
    {
      name: "TRANSFER_HOLD_ACTIVE (phone changed)",
      message: evaluateSpend(
        ctx({
          transferHoldUntil: new Date(NOW.getTime() + 12 * 3_600_000),
          transferHoldReason: TRANSFER_HOLD_REASON.PHONE_CHANGED,
        }),
      )!.message,
    },
    {
      name: "VELOCITY_HOURLY_COUNT_EXCEEDED",
      message: evaluateSpend(
        ctx({ tier: 3, hourly: { count: TIER_VELOCITY[3].hourlyCount, amount: 0 } }),
      )!.message,
    },
    {
      name: "VELOCITY_HOURLY_AMOUNT_EXCEEDED",
      message: evaluateSpend(
        ctx({ tier: 3, amount: 1_000, hourly: { count: 1, amount: TIER_VELOCITY[3].hourlyAmount - 500 } }),
      )!.message,
    },
    {
      name: "VELOCITY_DAILY_COUNT_EXCEEDED",
      message: evaluateSpend(ctx({ tier: 3, dailyCount: TIER_VELOCITY[3].dailyCount }))!.message,
    },
  ];

  for (const { name, message } of worstCases) {
    it(`${name} stays inside the client's budget`, () => {
      expect(
        message.length,
        `"${message}" is ${message.length} chars; the client replaces anything over ${CLIENT_REPLACEMENT_THRESHOLD}`,
      ).toBeLessThanOrEqual(BUDGET);
    });
  }

  it("contains none of the words the client reads as an internal error", () => {
    for (const { name, message } of worstCases) {
      expect(message, `${name} must not contain undefined/null/NaN`).not.toMatch(/\b(undefined|null|NaN)\b/);
    }
  });

  it("never renders a plural where a singular belongs", () => {
    // "1 more hours" is the kind of detail that makes a security message look automated
    // and untrustworthy at exactly the moment the customer is being told no.
    const oneHour = evaluateSpend(
      ctx({ transfersRestrictedUntil: new Date(NOW.getTime() + 30 * 60_000) }),
    )!.message;
    expect(oneHour).toContain("1 more hour");
    expect(oneHour).not.toContain("1 more hours");
  });
});
