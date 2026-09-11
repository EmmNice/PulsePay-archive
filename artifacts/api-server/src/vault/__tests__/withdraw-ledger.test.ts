/**
 * The vault withdrawal money path, end to end, against a real database.
 *
 * ## What this file guards
 *
 * Two defects and one deliberate new behaviour.
 *
 * **The ledger defect.** Breaking a vault used to credit the wallet with the NET payout and write
 * ONE row for it. A ₦10,000 vault produced a single ₦9,750 "Vault withdrawal" credit and nothing
 * whatsoever accounting for the missing ₦250. The customer could not reconcile their own
 * statement and support had no row to point at. It is now a genuine double entry — a gross credit
 * and an explicit penalty debit — and the tests check the invariant rather than the calls: that
 * the wallet ends on exactly the payout AND that the rows independently explain how it got there.
 * Asserting only the final balance would pass on the old, unexplained single-row version.
 *
 * **The hold.** A withdrawal no longer credits anything. It takes the principal out of the vault
 * and writes a `pending` row in `vault_payouts`; settlement credits it thirty minutes later. That
 * interval is the anti-fraud control, so the most important assertions here are the negative
 * ones: nothing reaches the wallet before `available_at`, and cancelling puts the principal back
 * with no fee and no ledger entry at all.
 *
 * **The stale-balance defect.** `saved_amount` is a STORED column and the claim did not zero it,
 * so a withdrawn vault reported its old balance for ever. Checked on both paths.
 *
 * ## Why a real database
 *
 * The arithmetic is done in SQL (`balance + x`, `balance - y` on numerics), the running-balance
 * snapshots are captured from returned rows, and the claims are conditional UPDATEs whose whole
 * purpose is to succeed at most once. Mocking the query builder would assert that we call the
 * functions we already know we call, and would catch none of: a wrong operator, numeric precision
 * loss, a snapshot taken from the wrong UPDATE, or a claim whose WHERE clause no longer excludes
 * a row it must.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const { storage } = await import("../../storage");
const { VAULT_EARLY_BREAK_PENALTY_RATE } = await import("../policy");
const { VAULT_PAYOUT_HOLD_MINUTES } = await import("../payoutPolicy");
const { settleOnePayout, settleDuePayouts } = await import("../settle");

const USER = "u1";
const WALLET = 1;
/** Balance the wallet starts every test with, so credits are visible as a delta. */
const OPENING = 1_000;
/** A moment comfortably past any hold created during a test. */
const AFTER_HOLD = () => new Date(Date.now() + (VAULT_PAYOUT_HOLD_MINUTES + 1) * 60_000);

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (id text PRIMARY KEY, kyc_tier integer NOT NULL DEFAULT 1,
postal_code                   varchar
);
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      balance numeric(12,2) NOT NULL DEFAULT 0,
      currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer,
      to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(12,2),
      available_balance_after numeric(12,2),
      type text NOT NULL,
      direction text,
      status text NOT NULL DEFAULT 'completed',
      note text,
      created_at timestamp NOT NULL DEFAULT now(),
      assigned_admin_id text,
      transfer_note text,
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE TABLE vault_savings (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      wallet_id integer NOT NULL,
      name text NOT NULL,
      target_amount numeric(10,2) NOT NULL,
      saved_amount numeric(10,2) NOT NULL DEFAULT '0.00',
      interest_rate numeric(5,2) NOT NULL DEFAULT '7.00',
      lock_until timestamp,
      is_locked boolean NOT NULL DEFAULT false,
      is_broken boolean NOT NULL DEFAULT false,
      is_completed boolean NOT NULL DEFAULT false,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE vault_payouts (
      id serial PRIMARY KEY,
      vault_id integer NOT NULL,
      user_id varchar NOT NULL,
      wallet_id integer NOT NULL,
      vault_name text,
      gross_amount numeric(12,2) NOT NULL,
      penalty_amount numeric(12,2) NOT NULL DEFAULT '0.00',
      net_amount numeric(12,2) NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      requested_at timestamp NOT NULL DEFAULT now(),
      available_at timestamp NOT NULL,
      credited_at timestamp,
      cancelled_at timestamp,
      cancelled_by text,
      failure_reason text,
      transaction_id integer
    );
    CREATE UNIQUE INDEX vault_payouts_one_pending_per_vault_idx
      ON vault_payouts (vault_id) WHERE status = 'pending';
    /*
     * Auto-fund tables, because withdrawFromVault and cancelVaultPayout now touch them in the same
     * transaction as the vault claim — closing a vault must stop its funding schedule, and
     * cancelling the withdrawal must give it back.
     *
     * Present here even though nothing in this file schedules anything: without them every test in
     * this suite failed on relation "vault_auto_fund_schedules" does not exist, which is how the
     * omission was found. Mirrors the drizzle model, per the convention this file already follows.
     *
     * No backticks in this comment: it sits inside a template literal, so one would end the string.
     */
    CREATE TABLE vault_auto_fund_schedules (
      id serial PRIMARY KEY,
      vault_id integer NOT NULL,
      user_id varchar NOT NULL,
      wallet_id integer NOT NULL,
      amount_kobo integer NOT NULL,
      frequency text NOT NULL,
      execution_day integer,
      execution_hour integer NOT NULL,
      execution_minute integer NOT NULL DEFAULT 0,
      start_date timestamp NOT NULL,
      end_date timestamp,
      status text NOT NULL DEFAULT 'active',
      next_run_at timestamp NOT NULL,
      last_run_at timestamp,
      cancelled_reason text,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX vault_autofund_one_live_per_vault
      ON vault_auto_fund_schedules (vault_id) WHERE status IN ('active', 'paused');
    CREATE TABLE vault_auto_fund_occurrences (
      id serial PRIMARY KEY,
      schedule_id integer NOT NULL,
      vault_id integer NOT NULL,
      user_id varchar NOT NULL,
      wallet_id integer NOT NULL,
      occurrence_key text NOT NULL,
      scheduled_for timestamp NOT NULL,
      amount_kobo integer NOT NULL,
      status text NOT NULL,
      skip_reason text,
      transaction_id integer,
      reference text NOT NULL,
      wallet_balance_kobo integer,
      created_at timestamp NOT NULL DEFAULT now()
    );
    /* THE once-only constraint - see migrate_vault_autofund.ts. */
    CREATE UNIQUE INDEX vault_autofund_occurrence_once
      ON vault_auto_fund_occurrences (schedule_id, occurrence_key);
    CREATE TABLE platform_revenue (
      id serial PRIMARY KEY,
      type text NOT NULL,
      amount numeric(10,2) NOT NULL,
      wholesale_cost numeric(10,2),
      net_margin numeric(10,2),
      reference_id text,
      description text,
      created_at timestamp DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM vault_auto_fund_occurrences; DELETE FROM vault_auto_fund_schedules;
    DELETE FROM platform_revenue; DELETE FROM vault_payouts; DELETE FROM vault_savings;
    DELETE FROM transactions;    DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id) VALUES ('${USER}');
    INSERT INTO wallets (id, user_id, balance) VALUES (${WALLET}, '${USER}', ${OPENING}.00);
    SELECT setval('wallets_id_seq', ${WALLET});
  `);
});

afterAll(async () => {
  await client.close();
});

async function seedVault(opts: {
  saved: number;
  locked: boolean;
  lockOffsetHours?: number;
  target?: number;
}): Promise<number> {
  const lock =
    opts.lockOffsetHours === undefined
      ? "NULL"
      : `now() + interval '${opts.lockOffsetHours} hours'`;
  const r: any = await client.query(
    `INSERT INTO vault_savings (user_id, wallet_id, name, target_amount, saved_amount, is_locked, lock_until)
     VALUES ('${USER}', ${WALLET}, 'Rent Fund', ${(opts.target ?? 50000).toFixed(2)}, ${opts.saved.toFixed(2)}, ${opts.locked}, ${lock})
     RETURNING id`,
  );
  return r.rows[0].id;
}

async function balance(): Promise<number> {
  const r: any = await client.query(`SELECT balance::float AS b FROM wallets WHERE id = ${WALLET}`);
  return r.rows[0].b;
}

async function vaultRow(id: number): Promise<{ saved: number; broken: boolean; completed: boolean }> {
  const r: any = await client.query(
    `SELECT saved_amount::float AS saved, is_broken AS broken, is_completed AS completed
       FROM vault_savings WHERE id = ${id}`,
  );
  return r.rows[0];
}

async function payouts(): Promise<Array<{
  id: number;
  status: string;
  gross: number;
  penalty: number;
  net: number;
  transaction_id: number | null;
  cancelled_by: string | null;
}>> {
  const r: any = await client.query(
    `SELECT id, status, gross_amount::float AS gross, penalty_amount::float AS penalty,
            net_amount::float AS net, transaction_id, cancelled_by
       FROM vault_payouts ORDER BY id`,
  );
  return r.rows;
}

async function ledger(): Promise<Array<{
  id: number;
  type: string;
  amount: number;
  direction: string | null;
  note: string | null;
  before: number | null;
  after: number | null;
}>> {
  const r: any = await client.query(
    `SELECT id, type, amount::float AS amount, direction, note,
            available_balance_before::float AS before, available_balance_after::float AS after
     FROM transactions ORDER BY id`,
  );
  return r.rows;
}

/** Request a withdrawal and immediately settle it, as the cron would after the hold. */
async function withdrawAndSettle(vaultId: number) {
  const requested = await storage.withdrawFromVault(vaultId, USER);
  const settled = await settleOnePayout(requested.payoutRecord.id, { now: AFTER_HOLD() });
  return { ...requested, settled };
}

describe("requesting a withdrawal moves nothing yet", () => {
  const SAVED = 10_000;
  const PENALTY = SAVED * VAULT_EARLY_BREAK_PENALTY_RATE; // 250
  const PAYOUT = SAVED - PENALTY; // 9750

  it("leaves the wallet untouched and writes no ledger row", async () => {
    /*
     * THE point of the hold. A withdrawal used to be irreversible the moment it was made, so
     * there was no interval in which anybody could intervene. If anything lands here, the
     * cancellation window below is decorative.
     */
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);

    expect(await balance()).toBe(OPENING);
    expect(await ledger()).toHaveLength(0);
  });

  it("books no revenue until the money actually moves", async () => {
    // A cancelled payout must never have contributed to a revenue figure. It cannot have, as
    // long as the penalty is booked at settlement rather than at request.
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);

    const r: any = await client.query(`SELECT count(*)::int AS n FROM platform_revenue`);
    expect(r.rows[0].n).toBe(0);
  });

  it("empties the vault and records the principal in the payout row", async () => {
    /*
     * The vault reads ₦0.00 with nothing yet in the wallet, so for the length of the hold this
     * row is the ONLY record of what the customer had. Losing it loses their principal.
     */
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);

    expect(await vaultRow(vaultId)).toMatchObject({ saved: 0, broken: true });
    const [p] = await payouts();
    expect(p).toMatchObject({ status: "pending", gross: SAVED, penalty: PENALTY, net: PAYOUT });
  });

  it("schedules settlement exactly the hold length ahead of the request", async () => {
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const { payoutRecord } = await storage.withdrawFromVault(vaultId, USER);

    const gap =
      new Date(payoutRecord.availableAt).getTime() - new Date(payoutRecord.requestedAt).getTime();
    expect(gap).toBe(VAULT_PAYOUT_HOLD_MINUTES * 60_000);
  });

  it("reports the same net figure it always did, so an older client is not wrong about money", async () => {
    // `payout` keeps its name and value. An app build that predates the hold will say "credited"
    // a few minutes early — wrong copy, right number.
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const { penalty, payout } = await storage.withdrawFromVault(vaultId, USER);
    expect(penalty).toBe(PENALTY);
    expect(payout).toBe(PAYOUT);
  });
});

describe("settlement pays nothing before the hold expires", () => {
  it("refuses a payout that is not yet due, and leaves it cancellable", async () => {
    /*
     * The negative control for the whole feature. If settlement ignores `available_at`, the hold
     * is thirty minutes of paperwork protecting nothing.
     */
    const vaultId = await seedVault({ saved: 10_000, locked: true, lockOffsetHours: 48 });
    const { payoutRecord } = await storage.withdrawFromVault(vaultId, USER);

    const result = await settleOnePayout(payoutRecord.id, { now: new Date() });

    expect(result).toBeNull();
    expect(await balance()).toBe(OPENING);
    expect((await payouts())[0].status).toBe("pending");
  });

  it("a batch pass does not even select it", async () => {
    const vaultId = await seedVault({ saved: 10_000, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);

    const outcome = await settleDuePayouts({ now: new Date(), database: testDb as any });
    expect(outcome.scanned).toBe(0);
    expect(await balance()).toBe(OPENING);
  });

  it("credits it once the time arrives", async () => {
    const vaultId = await seedVault({ saved: 10_000, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);

    const outcome = await settleDuePayouts({ now: AFTER_HOLD(), database: testDb as any });
    expect(outcome.credited).toBe(1);
    expect(outcome.creditedAmount).toBeCloseTo(9_750, 2);
    expect(await balance()).toBe(OPENING + 9_750);
  });
});

describe("settling an early break", () => {
  const SAVED = 10_000;
  const PENALTY = SAVED * VAULT_EARLY_BREAK_PENALTY_RATE; // 250
  const PAYOUT = SAVED - PENALTY; // 9750

  it("leaves the wallet with exactly the net payout", async () => {
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const { penalty, payout } = await withdrawAndSettle(vaultId);

    expect(penalty).toBe(PENALTY);
    expect(payout).toBe(PAYOUT);
    expect(await balance()).toBe(OPENING + PAYOUT);
  });

  it("writes TWO ledger rows: the gross return and the fee that explains the difference", async () => {
    // This is the original defect. Previously there was one row, for the net amount, and the
    // ₦250 was invisible to the customer.
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await withdrawAndSettle(vaultId);

    const rows = await ledger();
    expect(rows).toHaveLength(2);

    const [withdrawal, penalty] = rows;
    expect(withdrawal.type).toBe("vault_withdrawal");
    expect(withdrawal.direction).toBe("CREDIT");
    expect(withdrawal.amount).toBe(SAVED); // GROSS, not net

    expect(penalty.type).toBe("vault_break_penalty");
    expect(penalty.direction).toBe("DEBIT");
    expect(penalty.amount).toBe(PENALTY);
  });

  it("gives the penalty row a note a customer can understand on a statement", async () => {
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await withdrawAndSettle(vaultId);

    const penalty = (await ledger()).find((r) => r.type === "vault_break_penalty")!;
    expect(penalty.note).toContain("Rent Fund");
    expect(penalty.note).toContain("2.5%");
  });

  it("names the vault on the credit row even though the vault is already empty", async () => {
    // `vault_name` is snapshotted onto the payout for exactly this: at settlement the vault row
    // still exists but a customer reading "Vault withdrawal: #7" learns nothing.
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await withdrawAndSettle(vaultId);

    const credit = (await ledger()).find((r) => r.type === "vault_withdrawal")!;
    expect(credit.note).toContain("Rent Fund");
  });

  it("keeps the running-balance snapshots continuous across both rows", async () => {
    // A statement whose per-row balances do not chain is worse than no balances at all — it looks
    // like money appeared or vanished between lines.
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await withdrawAndSettle(vaultId);

    const [withdrawal, penalty] = await ledger();
    expect(withdrawal.before).toBe(OPENING);
    expect(withdrawal.after).toBe(OPENING + SAVED);
    expect(penalty.before).toBe(OPENING + SAVED);
    expect(penalty.after).toBe(OPENING + PAYOUT);
  });

  it("records the company side exactly once, at settlement", async () => {
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await withdrawAndSettle(vaultId);

    const r: any = await client.query(
      `SELECT type, amount::float AS amount, reference_id FROM platform_revenue`,
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].type).toBe("vault_break_penalty");
    expect(r.rows[0].amount).toBe(PENALTY);
    expect(r.rows[0].reference_id).toBe(String(vaultId));
  });

  it("links the payout to the ledger row it produced", async () => {
    // The audit trail's other end: given a payout, an operator must be able to find the credit.
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    await withdrawAndSettle(vaultId);

    const [p] = await payouts();
    const credit = (await ledger()).find((r) => r.type === "vault_withdrawal")!;
    expect(p.status).toBe("credited");
    expect(p.transaction_id).toBe(credit.id);
  });

  it("the two customer rows net to the same figure the API reported as payout", async () => {
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const { payout } = await withdrawAndSettle(vaultId);

    const rows = await ledger();
    const net = rows.reduce((sum, r) => sum + (r.direction === "CREDIT" ? r.amount : -r.amount), 0);
    expect(net).toBeCloseTo(payout, 2);
  });
});

describe("settling a matured or flexible vault", () => {
  it("writes a single row and charges nothing", async () => {
    // No penalty means no penalty row — the statement should not carry a ₦0.00 line implying a
    // fee was considered.
    const vaultId = await seedVault({ saved: 10_000, locked: true, lockOffsetHours: -48 });
    const { penalty, payout } = await withdrawAndSettle(vaultId);

    expect(penalty).toBe(0);
    expect(payout).toBe(10_000);
    expect(await balance()).toBe(OPENING + 10_000);

    const rows = await ledger();
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe("vault_withdrawal");
    expect(rows[0].amount).toBe(10_000);
  });

  it("charges nothing on a vault that was never locked", async () => {
    const vaultId = await seedVault({ saved: 2_500, locked: false });
    const { penalty, payout } = await withdrawAndSettle(vaultId);
    expect(penalty).toBe(0);
    expect(payout).toBe(2_500);
    expect(await ledger()).toHaveLength(1);
  });

  it("still holds a penalty-free withdrawal for the same thirty minutes", async () => {
    /*
     * The hold is not a fee mechanism — it is a fraud window — so it applies whether or not a
     * penalty does. A flexible vault is the EASIEST one for a thief to empty, precisely because
     * it costs them nothing.
     */
    const vaultId = await seedVault({ saved: 2_500, locked: false });
    await storage.withdrawFromVault(vaultId, USER);
    expect(await balance()).toBe(OPENING);
  });
});

describe("cancelling a pending payout", () => {
  const SAVED = 8_000;

  it("puts the full principal back and charges no penalty", async () => {
    /*
     * The whole point. The customer who did not authorise the withdrawal must end up exactly
     * where they started — not net of a fee for a withdrawal that never happened.
     */
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const { payoutRecord } = await storage.withdrawFromVault(vaultId, USER);

    await storage.cancelVaultPayout(payoutRecord.id, { userId: USER, cancelledBy: "customer" });

    expect(await vaultRow(vaultId)).toMatchObject({ saved: SAVED, broken: false });
    expect(await balance()).toBe(OPENING);
    expect(await ledger()).toHaveLength(0);
    const r: any = await client.query(`SELECT count(*)::int AS n FROM platform_revenue`);
    expect(r.rows[0].n).toBe(0);
  });

  it("records who cancelled it", async () => {
    // A disputed cancellation is exactly the case where this matters.
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const { payoutRecord } = await storage.withdrawFromVault(vaultId, USER);
    await storage.cancelVaultPayout(payoutRecord.id, { cancelledBy: "admin:ops-7" });

    const [p] = await payouts();
    expect(p.status).toBe("cancelled");
    expect(p.cancelled_by).toBe("admin:ops-7");
  });

  it("makes the vault withdrawable again", async () => {
    // A restored vault must be usable, otherwise cancelling strands the money differently.
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const first = await storage.withdrawFromVault(vaultId, USER);
    await storage.cancelVaultPayout(first.payoutRecord.id, { userId: USER, cancelledBy: "customer" });

    const second = await withdrawAndSettle(vaultId);
    expect(second.payout).toBeCloseTo(SAVED * (1 - VAULT_EARLY_BREAK_PENALTY_RATE), 2);
    expect(await balance()).toBeCloseTo(OPENING + SAVED * (1 - VAULT_EARLY_BREAK_PENALTY_RATE), 2);
  });

  it("recomputes isCompleted from the restored balance rather than replaying a stored flag", async () => {
    /*
     * The same rule `depositToVault` applies, so a restored vault cannot land in a state a
     * deposit could not have produced. A vault whose principal meets its target is complete.
     */
    const vaultId = await seedVault({ saved: 5_000, locked: false, target: 5_000 });
    const { payoutRecord } = await storage.withdrawFromVault(vaultId, USER);
    await storage.cancelVaultPayout(payoutRecord.id, { userId: USER, cancelledBy: "customer" });

    expect(await vaultRow(vaultId)).toMatchObject({ saved: 5_000, broken: false, completed: true });
  });

  it("refuses to cancel a payout that has already settled", async () => {
    /*
     * The money is in the wallet and may already have been spent. "Restoring" the vault here
     * would duplicate the principal — the customer would hold ₦9,750 in cash AND ₦10,000 in a
     * vault, out of a ₦10,000 saving.
     */
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const { payoutRecord } = await storage.withdrawFromVault(vaultId, USER);
    await settleOnePayout(payoutRecord.id, { now: AFTER_HOLD() });

    await expect(
      storage.cancelVaultPayout(payoutRecord.id, { userId: USER, cancelledBy: "customer" }),
    ).rejects.toThrow(/already been paid/);

    expect(await vaultRow(vaultId)).toMatchObject({ saved: 0, broken: true });
  });

  it("refuses a second cancellation of the same payout", async () => {
    // Otherwise the second one credits the vault again out of nothing.
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const { payoutRecord } = await storage.withdrawFromVault(vaultId, USER);
    await storage.cancelVaultPayout(payoutRecord.id, { userId: USER, cancelledBy: "customer" });

    await expect(
      storage.cancelVaultPayout(payoutRecord.id, { userId: USER, cancelledBy: "customer" }),
    ).rejects.toThrow(/no longer pending/);
    expect(await vaultRow(vaultId)).toMatchObject({ saved: SAVED });
  });

  it("will not cancel somebody else's payout, and does not admit it exists", async () => {
    await client.exec(`INSERT INTO users (id) VALUES ('attacker')`);
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const { payoutRecord } = await storage.withdrawFromVault(vaultId, USER);

    await expect(
      storage.cancelVaultPayout(payoutRecord.id, { userId: "attacker", cancelledBy: "customer" }),
    ).rejects.toThrow(/not found/);
    expect((await payouts())[0].status).toBe("pending");
  });

  it("refuses once the window has closed, even though settlement has not run", async () => {
    /*
     * The deliberate asymmetry, tested from the storage side. `isCancellable` compares against
     * `available_at`, so a payout the cron has not yet reached is past its window — but it is
     * still `pending`, so the CLAIM is what decides, and a customer whose cancel commits before
     * the credit still wins. What must never happen is a cancellation landing AFTER a credit.
     */
    const vaultId = await seedVault({ saved: SAVED, locked: true, lockOffsetHours: 48 });
    const { payoutRecord } = await storage.withdrawFromVault(vaultId, USER);

    await expect(
      storage.cancelVaultPayout(payoutRecord.id, {
        userId: USER,
        cancelledBy: "customer",
        now: AFTER_HOLD(),
      }),
    ).rejects.toThrow(/window/);
  });
});

describe("withdrawal remains claim-once", () => {
  it("refuses a second withdrawal of the same vault", async () => {
    // Preserving the existing guarantee: the claim is what stops a double payout.
    const vaultId = await seedVault({ saved: 5_000, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);
    await expect(storage.withdrawFromVault(vaultId, USER)).rejects.toThrow(/already withdrawn|not found/);

    await settleDuePayouts({ now: AFTER_HOLD(), database: testDb as any });
    expect(await balance()).toBe(OPENING + 4_875);
  });

  it("never leaves two payouts in flight for one vault", async () => {
    // Belt and braces on the claim: the database has a partial unique index for this, because
    // two pending payouts would each believe they held the principal.
    const vaultId = await seedVault({ saved: 5_000, locked: true, lockOffsetHours: 48 });
    await storage.withdrawFromVault(vaultId, USER);
    await storage.withdrawFromVault(vaultId, USER).catch(() => null);

    expect((await payouts()).filter((p) => p.status === "pending")).toHaveLength(1);
  });

  it("refuses a withdrawal by someone who does not own the vault", async () => {
    await client.exec(`INSERT INTO users (id) VALUES ('attacker')`);
    const vaultId = await seedVault({ saved: 5_000, locked: true, lockOffsetHours: 48 });
    await expect(storage.withdrawFromVault(vaultId, "attacker")).rejects.toThrow(/not found/);
    expect(await balance()).toBe(OPENING);
    expect(await ledger()).toHaveLength(0);
    expect(await payouts()).toHaveLength(0);
  });

  it("settling twice credits once", async () => {
    const vaultId = await seedVault({ saved: 5_000, locked: true, lockOffsetHours: 48 });
    const { payoutRecord } = await storage.withdrawFromVault(vaultId, USER);
    const now = AFTER_HOLD();

    const first = await settleOnePayout(payoutRecord.id, { now });
    const second = await settleOnePayout(payoutRecord.id, { now });

    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(await balance()).toBe(OPENING + 4_875);
    expect(await ledger()).toHaveLength(2);
  });

  /**
   * An empty vault is REFUSED, and refusing it changes nothing.
   *
   * ## What this test used to say
   *
   * It asserted `penalty === 0`, `payout === 0`, no balance change and no ledger rows — and every
   * one of those was true. It described the symptom accurately and mistook it for the intended
   * behaviour: because no money moved, a ₦0.00 withdrawal looked like a harmless no-op.
   *
   * It was not one. Reported as *"how can someone withdraw 0 naira? How is that even possible?"*,
   * and what actually happened to that customer was:
   *
   *   · `is_broken` was set, retiring a vault they had not finished with;
   *   · a real `pending` row went into `vault_payouts`;
   *   · they were emailed a receipt for a withdrawal of nothing;
   *   · the vault showed "Withdrawing" for thirty minutes with a Cancel button;
   *   · the vault's auto-fund schedule was deactivated as `vault_cancelled`;
   *   · and settlement then marked it `credited` via the `gross <= 0` short-circuit.
   *
   * A state change dressed up as a money movement, with nothing in the ledger to explain it. The
   * old assertions were all about the ledger, which is the one place the damage did NOT show.
   *
   * So this now asserts the refusal, and — more importantly — that the refusal is inert. The
   * ledger checks are kept and the state checks the old test was missing are added.
   */
  it("refuses to withdraw from an empty vault, and changes nothing when it does", async () => {
    const vaultId = await seedVault({ saved: 0, locked: true, lockOffsetHours: 48 });

    await expect(storage.withdrawFromVault(vaultId, USER)).rejects.toThrow(/nothing to withdraw/i);

    // No money moved and no ledger row — as before.
    expect(await balance()).toBe(OPENING);
    expect(await ledger()).toHaveLength(0);

    // And nothing else moved either, which is what the old test did not check.
    expect(await payouts(), "no payout row may be written").toHaveLength(0);
    const { rows } = await client.query<{ is_broken: boolean; saved_amount: string }>(
      `SELECT is_broken, saved_amount FROM vault_savings WHERE id = ${vaultId}`,
    );
    expect(rows[0]!.is_broken, "the vault must still be usable").toBe(false);
    expect(Number(rows[0]!.saved_amount)).toBe(0);
  });

  it("still refuses an empty vault that is NOT locked", async () => {
    /*
     * The lock is a pricing signal — it sets the early-break penalty, which is a percentage of the
     * principal. With a zero principal it governs nothing, so the refusal must not depend on it in
     * either direction. The vault in the report happened to be locked; an unlocked empty one is the
     * same refusal for the same reason.
     */
    const vaultId = await seedVault({ saved: 0, locked: false });
    await expect(storage.withdrawFromVault(vaultId, USER)).rejects.toThrow(/nothing to withdraw/i);
    expect(await payouts()).toHaveLength(0);
  });
});

/**
 * Closing an empty vault: the exit that did not exist.
 *
 * *"I create vault by mistake and now I can't see where to cancel it."* There was nowhere — no
 * close route, no delete route, no archive column, and the only way a vault ever left the list was
 * a withdrawal that settled. Which means the sole escape from a typo was the ₦0.00 withdrawal
 * refused above, so this had to exist for that refusal not to trap the customer.
 *
 * A DB test rather than a source assertion because the guarantee is a compare-and-set, and the
 * thing worth proving is what the DATABASE does when the vault is not empty.
 */
describe("an empty vault can be closed", () => {
  it("removes an empty vault from the customer's list", async () => {
    const vaultId = await seedVault({ saved: 0, locked: true, lockOffsetHours: 48 });

    const closed = await storage.closeEmptyVault(vaultId, USER);
    expect(closed.isBroken).toBe(true);

    // Gone from the list — `getVaultSavings` hides broken vaults with no outstanding payout.
    const listed = await storage.getVaultSavings(USER);
    expect(listed.map((v) => v.id)).not.toContain(vaultId);
  });

  it("moves no money and writes no payout row", async () => {
    /*
     * The property that makes this safe to leave unguarded by a PIN. If closing could ever credit
     * a wallet it would be a second money-moving path out of a vault — and one that bypasses the
     * thirty-minute hold the withdrawal path exists to impose.
     */
    const vaultId = await seedVault({ saved: 0, locked: false });
    await storage.closeEmptyVault(vaultId, USER);
    expect(await balance()).toBe(OPENING);
    expect(await ledger()).toHaveLength(0);
    expect(await payouts()).toHaveLength(0);
  });

  it("REFUSES to close a vault that still holds money", async () => {
    /*
     * The whole design in one assertion. A funded vault must go through `withdrawFromVault`, with
     * its penalty quote and its cancellation window. Closing is a lifecycle operation and must
     * never become a way to make money disappear from a vault — which is exactly what would happen
     * here, since closing writes no payout and credits no wallet.
     */
    const vaultId = await seedVault({ saved: 5_000, locked: false });

    await expect(storage.closeEmptyVault(vaultId, USER)).rejects.toThrow(/still holds money/i);

    const { rows } = await client.query<{ is_broken: boolean; saved_amount: string }>(
      `SELECT is_broken, saved_amount FROM vault_savings WHERE id = ${vaultId}`,
    );
    expect(rows[0]!.is_broken, "the vault must be untouched").toBe(false);
    expect(Number(rows[0]!.saved_amount), "and must still hold every naira").toBe(5_000);
  });

  it("refuses to close somebody else's vault, and says only 'not found'", async () => {
    /*
     * Indistinguishable from a vault that does not exist, on purpose: the disambiguating "still
     * holds money" message must never confirm the existence of a stranger's vault.
     */
    const vaultId = await seedVault({ saved: 0, locked: false });
    await expect(storage.closeEmptyVault(vaultId, "someone-else")).rejects.toThrow(/not found/i);

    const { rows } = await client.query<{ is_broken: boolean }>(
      `SELECT is_broken FROM vault_savings WHERE id = ${vaultId}`,
    );
    expect(rows[0]!.is_broken).toBe(false);
  });

  it("refuses to close a vault twice", async () => {
    const vaultId = await seedVault({ saved: 0, locked: false });
    await storage.closeEmptyVault(vaultId, USER);
    // Already broken, so the CAS matches nothing — and the re-read reports it as gone.
    await expect(storage.closeEmptyVault(vaultId, USER)).rejects.toThrow(/not found/i);
  });

  it("refuses while a withdrawal is still pending on the vault", async () => {
    /*
     * Not a formality. `cancelVaultPayout` restores a payout by writing `gross_amount` back into
     * `saved_amount` and clearing `is_broken` — so closing a vault with a cancellable payout
     * against it would let that cancellation resurrect a closed vault AND put money into it.
     */
    const vaultId = await seedVault({ saved: 3_000, locked: false });
    await storage.withdrawFromVault(vaultId, USER);

    await expect(storage.closeEmptyVault(vaultId, USER)).rejects.toThrow(
      /withdrawal in progress/i,
    );
  });
});

describe("a payout whose stored figures do not reconcile is not paid", () => {
  it("is marked failed rather than credited or retried for ever", async () => {
    /*
     * `net = gross − penalty` is an invariant established from ONE server-side quote. If it does
     * not hold, something has edited these columns and we cannot tell which of the three to
     * trust — so the one thing that must not happen is paying out a figure we cannot justify.
     * Marking it `failed` puts it in front of an operator instead of looping hourly on a row that
     * will never validate.
     */
    const vaultId = await seedVault({ saved: 10_000, locked: true, lockOffsetHours: 48 });
    const { payoutRecord } = await storage.withdrawFromVault(vaultId, USER);
    await client.query(
      `UPDATE vault_payouts SET net_amount = 99999.00 WHERE id = ${payoutRecord.id}`,
    );

    const result = await settleOnePayout(payoutRecord.id, { now: AFTER_HOLD() });

    expect(result).toBeNull();
    expect(await balance()).toBe(OPENING);
    expect((await payouts())[0].status).toBe("failed");
  });
});

describe("the early-break fee does not consume the daily transaction allowance", () => {
  it("is excluded from the rolling-24h spend total", async () => {
    // The penalty is a charge PulsePay levies, not spending the customer chose. Counting it
    // would quietly shrink the allowance they were promised, and could produce a "daily limit
    // reached" error on a transfer they were entitled to make.
    const { sumDailySpend } = await import("../../limits");
    const vaultId = await seedVault({ saved: 10_000, locked: true, lockOffsetHours: 48 });
    await withdrawAndSettle(vaultId);

    expect(await sumDailySpend(testDb as any, WALLET)).toBe(0);
  });
});
