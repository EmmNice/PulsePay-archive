/**
 * Referral cash rewards — the reward engine, end to end, against a real Postgres.
 *
 * ## The defects these pin
 *
 * 1. THE BUDGET COUNTER ADVANCED TWICE PER REFERRAL. `checkAndProcessMilestone`
 *    ran two different budget implementations back to back: a convoluted
 *    `UPDATE bank_controls ... RETURNING (LEAST(...))` whose result was assigned
 *    to `budgetResult` and never read, and then — introduced by a comment saying
 *    "the above SQL is overly complex, use a cleaner two-step" — a locked read,
 *    application maths and a second increment. Both executed, so one referral
 *    burned two referrals' worth of budget and the cap silently stopped paying at
 *    half the configured spend. `advances the spend counter exactly once` is the
 *    behavioural guard; the source assertions below stop the deleted statement
 *    being "restored" as the merge artefact it looks like.
 *
 * 2. THE FIRST STATEMENT WROTE A COLUMN THAT DOES NOT EXIST. It set
 *    `"updatedAt" = NOW()` — a quoted, therefore case-sensitive, identifier. The
 *    physical column is `updated_at`. Postgres raised an error, the outer
 *    try/catch swallowed it ("milestone failure must never break the primary
 *    flow"), and the whole transaction rolled back — so in practice NO referral
 *    was ever completing at all. `a milestone actually completes` would have
 *    failed against the old code for this reason alone.
 *
 * 3. THE REWARD WAS THE WRONG THING. Three free-transfer tokens to the referrer
 *    only. It is now ₦500 cash to BOTH parties, and the token balance must be
 *    left alone by this path.
 *
 * 4. MONEY MOVED WITH NO OPERATOR IN THE LOOP. Hitting the milestone credited
 *    immediately. It now moves to `earned` and credits nothing until an operator
 *    approves, or until `referral_auto_payout` is explicitly switched on.
 *
 * ## Why a real database
 *
 * Every guarantee that matters here is a database guarantee: `SELECT ... FOR
 * UPDATE` idempotency, one transaction spanning two wallet credits, a UNIQUE
 * index stopping a second referral, all-or-nothing budget arithmetic. A mocked
 * `db` would assert the code's intentions rather than Postgres's behaviour.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";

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

const referral = await import("../referral");
const { storage } = await import("../storage");
type DbTransaction = import("../storage").DbTransaction;

const SRC = join(__dirname, "..");
const referralSource = readFileSync(join(SRC, "referral.ts"), "utf8");

/**
 * referral.ts with comments removed.
 *
 * The "this must no longer exist" assertions have to run against CODE. The file
 * documents at length what was deleted and why — naming `budgetResult`, quoting
 * `"updatedAt"` — so matching the raw source would fail on the very explanation
 * that stops the deletion being reverted.
 */
const referralCode = referralSource
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      email text,
      first_name text,
      last_name text,
      referral_code varchar,
      referred_by varchar,
      bvn_verified boolean DEFAULT false NOT NULL,
      -- Both sides must qualify, and a suspended referrer is refused, so the gate
      -- reads this column.
      is_suspended boolean DEFAULT false NOT NULL,
      free_transfer_tokens integer DEFAULT 0 NOT NULL,
      created_at timestamp DEFAULT now(),
      updated_at timestamp DEFAULT now(),
      postal_code                   varchar
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id text NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      balance numeric(10,2) DEFAULT '0.00' NOT NULL,
      currency text DEFAULT 'NGN' NOT NULL
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid DEFAULT gen_random_uuid() NOT NULL UNIQUE,
      gateway_transaction_reference text,
      from_wallet_id integer REFERENCES wallets(id),
      to_wallet_id integer REFERENCES wallets(id),
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(12,2),
      available_balance_after numeric(12,2),
      type text NOT NULL,
      direction text,
      status text DEFAULT 'completed' NOT NULL,
      note text,
      created_at timestamp DEFAULT now(),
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
    CREATE TABLE referrals (
      id serial PRIMARY KEY,
      referrer_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      referee_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status text DEFAULT 'pending' NOT NULL,
      completed_at timestamp,
      tokens_awarded integer DEFAULT 0 NOT NULL,
      created_at timestamp DEFAULT now(),
      referrer_reward_ngn numeric(12,2) DEFAULT '0.00' NOT NULL,
      referee_reward_ngn numeric(12,2) DEFAULT '0.00' NOT NULL,
      earned_at timestamp,
      approved_at timestamp,
      approved_by text,
      paid_at timestamp,
      rejected_at timestamp,
      rejected_by text,
      rejection_reason text,
      referrer_transaction_id integer,
      referee_transaction_id integer
    );
    CREATE UNIQUE INDEX referrals_referee_unique ON referrals (referee_id);
    CREATE TABLE bank_controls (
      id serial PRIMARY KEY,
      key text NOT NULL UNIQUE,
      value text NOT NULL,
      description text,
      updated_at timestamp DEFAULT now(),
      updated_by text
    );
  `);
});

afterAll(async () => {
  await client.close();
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

let seq = 0;

/**
 * A fixture customer.
 *
 * `bvn` defaults to TRUE — i.e. an ordinary verified customer — because both sides of a
 * referral must now be verified before either is credited, and the referrer in most of
 * these tests is incidental scaffolding rather than the thing under test. Every test
 * that cares about an unverified party says so explicitly with `bvn: false`.
 */
async function makeUser(
  opts: { code?: string; bvn?: boolean; wallet?: boolean; balance?: string; suspended?: boolean } = {},
) {
  const id = `u${++seq}`;
  const code = opts.code ?? `PPTEST${String(seq).padStart(2, "0")}`;
  await client.query(
    `INSERT INTO users (id, email, first_name, last_name, referral_code, bvn_verified, is_suspended)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, `${id}@test.local`, `First${id}`, `Last${id}`, code, opts.bvn ?? true, opts.suspended ?? false],
  );
  let walletId: number | null = null;
  if (opts.wallet !== false) {
    const r = await client.query<{ id: number }>(
      `INSERT INTO wallets (user_id, balance) VALUES ($1, $2) RETURNING id`,
      [id, opts.balance ?? "0.00"],
    );
    walletId = r.rows[0].id;
  }
  return { id, code, walletId };
}

/** Give a user a completed qualifying funding credit. */
async function fund(walletId: number, amount: string, type = "funding") {
  await client.query(
    `INSERT INTO transactions (to_wallet_id, amount, type, direction, status)
     VALUES ($1, $2, $3, 'CREDIT', 'completed')`,
    [walletId, amount, type],
  );
}

async function setControl(key: string, value: string) {
  await client.query(
    `INSERT INTO bank_controls (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = $2`,
    [key, value],
  );
}

async function getControlValue(key: string): Promise<string | null> {
  const r = await client.query<{ value: string }>(`SELECT value FROM bank_controls WHERE key = $1`, [key]);
  return r.rows[0]?.value ?? null;
}

/** The control as a NUMBER — the naira value is what matters, not its text form. */
async function getControlNgn(key: string): Promise<number> {
  const raw = await getControlValue(key);
  return raw === null ? Number.NaN : Number(raw);
}

async function getReferralRow(id: number) {
  const r = await client.query<any>(`SELECT * FROM referrals WHERE id = $1`, [id]);
  return r.rows[0];
}

async function balanceOf(walletId: number): Promise<string> {
  const r = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]);
  return r.rows[0].balance;
}

/** A referrer + a fully-qualified referee, with the relationship logged. */
async function makeQualifiedPair(rewardNgn = 500) {
  await setControl("referral_cash_reward_ngn", String(rewardNgn));
  const referrer = await makeUser();
  const referee = await makeUser({ bvn: true });
  await referral.registerReferral(referee.id, referrer.code);
  await fund(referee.walletId!, "1000.00");
  const r = await client.query<{ id: number }>(
    `SELECT id FROM referrals WHERE referee_id = $1`, [referee.id],
  );
  return { referrer, referee, referralId: r.rows[0].id };
}

beforeEach(async () => {
  await client.exec(`DELETE FROM referrals; DELETE FROM transactions; DELETE FROM wallets; DELETE FROM users; DELETE FROM bank_controls;`);
  // Defaults matching controls.ts, set explicitly so each test starts from a
  // known promotional budget rather than inheriting the previous test's spend.
  await setControl("referral_cash_reward_ngn", "500");
  await setControl("referral_cash_budget_cap_ngn", "1000000");
  await setControl("referral_cash_paid_ngn", "0");
  await setControl("referral_auto_payout", "false");
  await setControl("referral_funding_threshold_ngn", "1000");
});

// ─────────────────────────────────────────────────────────────────────────────
// TASK A — the double-increment bug
// ─────────────────────────────────────────────────────────────────────────────

describe("Task A — the budget counter must advance exactly once per referral", () => {
  it("advances the spend counter by exactly the total paid, once", async () => {
    const { referee, referralId } = await makeQualifiedPair(500);
    await referral.checkAndProcessMilestone(referee.id);

    // Earning must not touch the money counter at all.
    expect(await getControlNgn("referral_cash_paid_ngn")).toBe(0);

    const result = await referral.payReferral(referralId, { approvedBy: "admin-1" });
    expect(result.ok).toBe(true);

    // ₦500 + ₦500 = ₦1,000. The old code would have recorded ₦2,000 because two
    // increments ran for a single award.
    expect(await getControlNgn("referral_cash_paid_ngn")).toBe(1000);
  });

  it("a milestone actually completes — the old quoted \"updatedAt\" write aborted the whole transaction", async () => {
    const { referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);
    const row = await getReferralRow(referralId);
    expect(row.status).toBe("earned");
    expect(row.earned_at).not.toBeNull();
  });

  it("writes bank_controls with the snake_case column that exists", async () => {
    const { referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);
    const before = await client.query<{ updated_at: Date }>(
      `SELECT updated_at FROM bank_controls WHERE key = 'referral_cash_paid_ngn'`,
    );
    await referral.payReferral(referralId, { approvedBy: "admin-1" });
    const after = await client.query<{ updated_at: Date }>(
      `SELECT updated_at FROM bank_controls WHERE key = 'referral_cash_paid_ngn'`,
    );
    // If the identifier were still quoted camelCase this would have thrown.
    expect(after.rows[0].updated_at).not.toBeNull();
    expect(new Date(after.rows[0].updated_at).getTime())
      .toBeGreaterThanOrEqual(new Date(before.rows[0].updated_at).getTime());
  });

  it("the deleted convoluted UPDATE ... RETURNING statement has not been restored", () => {
    // The signature of the removed statement: a RETURNING with nested LEAST /
    // GREATEST over the same subtraction, and the dead binding it fed.
    expect(referralCode).not.toMatch(/budgetResult/);
    expect(referralCode).not.toMatch(/AS\s+tokens_awarded/);
    expect(referralCode).not.toMatch(/GREATEST\s*\(/);
    expect(referralCode).not.toMatch(/RETURNING\s*\n?\s*\(?\s*LEAST/);
    // No quoted camelCase identifier anywhere in this file's SQL.
    expect(referralCode).not.toContain('"updatedAt"');
    // The token award is gone from this path entirely.
    expect(referralCode).not.toMatch(/freeTransferTokens/);
    expect(referralCode).not.toMatch(/TOKEN_REWARD/);
    // And there is exactly ONE place that writes the spend counter.
    const spendWrites = referralCode.match(/UPDATE bank_controls SET value/g) ?? [];
    expect(spendWrites).toHaveLength(1);
  });

  it("carries the explanation, so the deletion is not undone as an accident", () => {
    expect(referralSource).toMatch(/merge artefact/i);
    expect(referralSource).toMatch(/TWICE|twice/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TASK B — ₦500 cash to BOTH parties, no tokens
// ─────────────────────────────────────────────────────────────────────────────

describe("Task B — ₦500 cash to both parties", () => {
  it("credits both wallets with the configured amount", async () => {
    const { referrer, referee, referralId } = await makeQualifiedPair(500);
    await referral.checkAndProcessMilestone(referee.id);
    const result = await referral.payReferral(referralId, { approvedBy: "admin-1" });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.amountPerSideNgn).toBe(500);
      expect(result.totalPaidNgn).toBe(1000);
    }
    expect(await balanceOf(referrer.walletId!)).toBe("500.00");
    expect(await balanceOf(referee.walletId!)).toBe("500.00");
  });

  it("writes one ledger row per side so it appears on each statement", async () => {
    const { referrer, referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);
    await referral.payReferral(referralId, { approvedBy: "admin-1" });

    const rows = await client.query<any>(
      `SELECT to_wallet_id, amount, type, direction, status, note,
              available_balance_before, available_balance_after
       FROM transactions WHERE type = $1 ORDER BY to_wallet_id`,
      [referral.REFERRAL_LEDGER_TYPE],
    );
    expect(rows.rows).toHaveLength(2);
    const wallets = rows.rows.map((r) => r.to_wallet_id).sort((a, b) => a - b);
    expect(wallets).toEqual([referrer.walletId, referee.walletId].sort((a, b) => a! - b!));
    for (const row of rows.rows) {
      expect(row.amount).toBe("500.00");
      expect(row.direction).toBe("CREDIT");
      expect(row.status).toBe("completed");
      expect(row.note).toBeTruthy();
      // The running-balance snapshot creditWallet guarantees.
      expect(row.available_balance_before).toBe("0.00");
      expect(row.available_balance_after).toBe("500.00");
    }
  });

  it("does not use a ledger type that would itself satisfy the funding requirement", async () => {
    // If a referral bonus counted as qualifying funding, free money would
    // bootstrap more free money.
    expect(["funding", "topup", "credit"]).not.toContain(referral.REFERRAL_LEDGER_TYPE);
  });

  it("awards no free-transfer tokens and leaves the token balance untouched", async () => {
    const { referrer, referee, referralId } = await makeQualifiedPair();
    await client.query(`UPDATE users SET free_transfer_tokens = 7 WHERE id = $1`, [referrer.id]);

    await referral.checkAndProcessMilestone(referee.id);
    await referral.payReferral(referralId, { approvedBy: "admin-1" });

    const r = await client.query<{ free_transfer_tokens: number }>(
      `SELECT free_transfer_tokens FROM users WHERE id = $1`, [referrer.id],
    );
    expect(r.rows[0].free_transfer_tokens).toBe(7);
    expect((await getReferralRow(referralId)).tokens_awarded).toBe(0);
    // And the old token counter key is never written by this path.
    expect(await getControlValue("referral_tokens_awarded")).toBeNull();
  });

  it("reads the amount from the operator control, so it changes without a deploy", async () => {
    const { referrer, referee, referralId } = await makeQualifiedPair(750);
    await referral.checkAndProcessMilestone(referee.id);
    await referral.payReferral(referralId, { approvedBy: "admin-1" });
    expect(await balanceOf(referrer.walletId!)).toBe("750.00");
    expect(await getControlNgn("referral_cash_paid_ngn")).toBe(1500);
  });

  it("counts the NAIRA budget on new keys, never reinterpreting the token counter", async () => {
    // A pre-existing token count must not be read as naira already spent.
    await setControl("referral_tokens_awarded", "300");
    await setControl("referral_reward_budget_cap", "10000");
    const { referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);
    await referral.payReferral(referralId, { approvedBy: "admin-1" });
    expect(await getControlNgn("referral_cash_paid_ngn")).toBe(1000);
    // The legacy keys are left exactly as they were.
    expect(await getControlValue("referral_tokens_awarded")).toBe("300");
  });

  it("keeps a cap, and refuses all-or-nothing rather than paying one side", async () => {
    // Room for ₦600 — not enough for two ₦500 sides.
    await setControl("referral_cash_budget_cap_ngn", "600");
    const { referrer, referee, referralId } = await makeQualifiedPair(500);
    await referral.checkAndProcessMilestone(referee.id);

    const result = await referral.payReferral(referralId, { approvedBy: "admin-1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("BUDGET_EXHAUSTED");
    expect(await balanceOf(referrer.walletId!)).toBe("0.00");
    expect(await balanceOf(referee.walletId!)).toBe("0.00");
    // It stays earned so the operator can pay it after raising the cap.
    expect((await getReferralRow(referralId)).status).toBe("earned");

    await setControl("referral_cash_budget_cap_ngn", "1000");
    const retry = await referral.payReferral(referralId, { approvedBy: "admin-1" });
    expect(retry.ok).toBe(true);
    expect(await balanceOf(referrer.walletId!)).toBe("500.00");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Milestone conditions
// ─────────────────────────────────────────────────────────────────────────────

describe("milestone conditions — the anti-abuse bar", () => {
  it("does not earn without BVN verification", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: false });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId!, "5000.00");

    await referral.checkAndProcessMilestone(referee.id);
    const r = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(r.rows[0].status).toBe("pending");
  });

  it("does not earn without a qualifying funding — an unfunded farm collects nothing", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);

    await referral.checkAndProcessMilestone(referee.id);
    let r = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(r.rows[0].status).toBe("pending");

    // Below the threshold is still not enough.
    await fund(referee.walletId!, "999.99");
    await referral.checkAndProcessMilestone(referee.id);
    r = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(r.rows[0].status).toBe("pending");
  });

  it("ignores a funding that has not completed", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await client.query(
      `INSERT INTO transactions (to_wallet_id, amount, type, direction, status)
       VALUES ($1, '5000.00', 'funding', 'CREDIT', 'pending')`,
      [referee.walletId],
    );
    await referral.checkAndProcessMilestone(referee.id);
    const r = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(r.rows[0].status).toBe("pending");
  });

  it("honours a reconfigured funding threshold", async () => {
    await setControl("referral_funding_threshold_ngn", "5000");
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId!, "1000.00");

    await referral.checkAndProcessMilestone(referee.id);
    let r = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(r.rows[0].status).toBe("pending");

    await fund(referee.walletId!, "5000.00");
    await referral.checkAndProcessMilestone(referee.id);
    r = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(r.rows[0].status).toBe("earned");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TASK C — the two-step payout
// ─────────────────────────────────────────────────────────────────────────────

describe("Task C — two-step payout", () => {
  it("hitting the milestone moves to earned and credits NOTHING", async () => {
    const { referrer, referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);

    const row = await getReferralRow(referralId);
    expect(row.status).toBe("earned");
    expect(row.referrer_reward_ngn).toBe("500.00");
    expect(row.referee_reward_ngn).toBe("500.00");
    expect(row.paid_at).toBeNull();
    expect(row.approved_at).toBeNull();

    expect(await balanceOf(referrer.walletId!)).toBe("0.00");
    expect(await balanceOf(referee.walletId!)).toBe("0.00");
    const txs = await client.query(`SELECT id FROM transactions WHERE type = $1`, [referral.REFERRAL_LEDGER_TYPE]);
    expect(txs.rows).toHaveLength(0);
  });

  it("auto-payout is OFF by default, so money never moves unattended", async () => {
    await client.query(`DELETE FROM bank_controls WHERE key = 'referral_auto_payout'`);
    const { referrer, referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);
    expect((await getReferralRow(referralId)).status).toBe("earned");
    expect(await balanceOf(referrer.walletId!)).toBe("0.00");
  });

  it("pays immediately when the operator switches auto-payout on", async () => {
    await setControl("referral_auto_payout", "true");
    const { referrer, referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);

    const row = await getReferralRow(referralId);
    expect(row.status).toBe("paid");
    expect(row.approved_by).toBe("system:auto_payout");
    expect(row.paid_at).not.toBeNull();
    expect(await balanceOf(referrer.walletId!)).toBe("500.00");
    expect(await balanceOf(referee.walletId!)).toBe("500.00");
  });

  it("records the approver and both ledger row ids on approval", async () => {
    const { referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);
    const result = await referral.payReferral(referralId, { approvedBy: "admin-42" });

    const row = await getReferralRow(referralId);
    expect(row.status).toBe("paid");
    expect(row.approved_by).toBe("admin-42");
    expect(row.approved_at).not.toBeNull();
    expect(row.paid_at).not.toBeNull();
    if (result.ok) {
      expect(row.referrer_transaction_id).toBe(result.referrerTransactionId);
      expect(row.referee_transaction_id).toBe(result.refereeTransactionId);
    }
  });

  it("is IDEMPOTENT — approving twice never pays twice", async () => {
    const { referrer, referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);

    const first = await referral.payReferral(referralId, { approvedBy: "admin-1" });
    const second = await referral.payReferral(referralId, { approvedBy: "admin-1" });
    const third = await referral.payReferral(referralId, { approvedBy: "admin-2" });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("ALREADY_PAID");
    expect(third.ok).toBe(false);

    expect(await balanceOf(referrer.walletId!)).toBe("500.00");
    expect(await balanceOf(referee.walletId!)).toBe("500.00");
    expect(await getControlNgn("referral_cash_paid_ngn")).toBe(1000);
    const txs = await client.query(`SELECT id FROM transactions WHERE type = $1`, [referral.REFERRAL_LEDGER_TYPE]);
    expect(txs.rows).toHaveLength(2);
  });

  it("pays nothing twice even when two approvals race", async () => {
    const { referrer, referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);

    const results = await Promise.all([
      referral.payReferral(referralId, { approvedBy: "admin-1" }),
      referral.payReferral(referralId, { approvedBy: "admin-2" }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await balanceOf(referrer.walletId!)).toBe("500.00");
    expect(await balanceOf(referee.walletId!)).toBe("500.00");
  });

  it("will not pay a referral that has not earned yet", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: false });
    await referral.registerReferral(referee.id, referrer.code);
    const r = await client.query<{ id: number }>(`SELECT id FROM referrals WHERE referee_id = $1`, [referee.id]);

    const result = await referral.payReferral(r.rows[0].id, { approvedBy: "admin-1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("NOT_EARNED");
    expect(await balanceOf(referrer.walletId!)).toBe("0.00");
  });

  it("reports a missing referral rather than throwing", async () => {
    const result = await referral.payReferral(999999, { approvedBy: "admin-1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("NOT_FOUND");
  });

  it("refuses to pay when a party has no wallet, and moves nothing", async () => {
    await setControl("referral_cash_reward_ngn", "500");
    const referrer = await makeUser({ wallet: false });
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId!, "1000.00");
    await referral.checkAndProcessMilestone(referee.id);
    const r = await client.query<{ id: number }>(`SELECT id FROM referrals WHERE referee_id = $1`, [referee.id]);

    const result = await referral.payReferral(r.rows[0].id, { approvedBy: "admin-1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("WALLET_MISSING");
    // The referee, who does have a wallet, must not have been paid alone.
    expect(await balanceOf(referee.walletId!)).toBe("0.00");
    expect(await getControlNgn("referral_cash_paid_ngn")).toBe(0);
  });
});

describe("rejection", () => {
  it("records the reason and the actor, and pays nothing", async () => {
    const { referrer, referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);

    const result = await referral.rejectReferral(referralId, { rejectedBy: "admin-9", reason: "Duplicate device" });
    expect(result.ok).toBe(true);

    const row = await getReferralRow(referralId);
    expect(row.status).toBe("rejected");
    expect(row.rejected_by).toBe("admin-9");
    expect(row.rejection_reason).toBe("Duplicate device");
    expect(await balanceOf(referrer.walletId!)).toBe("0.00");
    expect(await balanceOf(referee.walletId!)).toBe("0.00");
    expect(await getControlNgn("referral_cash_paid_ngn")).toBe(0);
  });

  it("a rejected referral can never then be paid", async () => {
    const { referrer, referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);
    await referral.rejectReferral(referralId, { rejectedBy: "admin-9", reason: "Fraud" });

    const result = await referral.payReferral(referralId, { approvedBy: "admin-1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("REJECTED");
    expect(await balanceOf(referrer.walletId!)).toBe("0.00");
  });

  it("a paid referral cannot be retroactively rejected", async () => {
    const { referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);
    await referral.payReferral(referralId, { approvedBy: "admin-1" });

    const result = await referral.rejectReferral(referralId, { rejectedBy: "admin-9", reason: "Too late" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("ALREADY_PAID");
    expect((await getReferralRow(referralId)).status).toBe("paid");
  });

  it("rejecting twice is reported, not repeated", async () => {
    const { referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);
    await referral.rejectReferral(referralId, { rejectedBy: "admin-9", reason: "First" });
    const second = await referral.rejectReferral(referralId, { rejectedBy: "admin-9", reason: "Second" });
    expect(second.ok).toBe(false);
    expect((await getReferralRow(referralId)).rejection_reason).toBe("First");
  });
});

describe("legacy `completed` rows", () => {
  it("are treated as settled and are never paid ₦500 retroactively", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    const r = await client.query<{ id: number }>(
      `INSERT INTO referrals (referrer_id, referee_id, status, tokens_awarded, completed_at)
       VALUES ($1, $2, 'completed', 3, now()) RETURNING id`,
      [referrer.id, referee.id],
    );
    const referralId = r.rows[0].id;

    const result = await referral.payReferral(referralId, { approvedBy: "admin-1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("LEGACY_SETTLED");
    expect(await balanceOf(referrer.walletId!)).toBe("0.00");
    // Their token award is left exactly as it was.
    expect((await getReferralRow(referralId)).tokens_awarded).toBe(3);
  });

  it("are not re-detected by the milestone check", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await client.query(
      `INSERT INTO referrals (referrer_id, referee_id, status, tokens_awarded, completed_at)
       VALUES ($1, $2, 'completed', 3, now())`,
      [referrer.id, referee.id],
    );
    await fund(referee.walletId!, "5000.00");
    await referral.checkAndProcessMilestone(referee.id);
    const row = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(row.rows[0].status).toBe("completed");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TASK E — tamper-proofing
// ─────────────────────────────────────────────────────────────────────────────

describe("Task E — tamper-proofing", () => {
  it("1. a user cannot change their own referralCode through any customer route", () => {
    const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
    const onboarding = readFileSync(join(SRC, "onboarding.ts"), "utf8");

    /*
     * The profile route builds an explicit `updateData` allowlist (firstName,
     * middleName, lastName, phone and the derived verification flags) rather than
     * spreading req.body, so `referralCode` has no path in. This asserts the
     * allowlist shape survives, because switching it to a spread is exactly how
     * mass assignment gets reintroduced.
     */
    const profileRoute = routes.slice(
      routes.indexOf('app.patch("/api/auth/profile"'),
      routes.indexOf('app.post("/api/auth/profile/avatar"'),
    );
    expect(profileRoute.length).toBeGreaterThan(100);
    expect(profileRoute).not.toMatch(/referralCode/);
    expect(profileRoute).toMatch(/const updateData: Record<string, any> = \{\}/);
    expect(profileRoute).not.toMatch(/\.set\(\{\s*\.\.\.req\.body/);

    /*
     * No `db.update(users).set({...})` anywhere may carry referralCode.
     *
     * Scanning the whole file for the identifier would false-positive on the
     * legitimate SELECT projections and response fields, so this looks only at
     * what each update actually SETS — which is the thing that could tamper.
     */
    for (const [name, source] of [["routes.ts", routes], ["onboarding.ts", onboarding]] as const) {
      const updates = [...source.matchAll(/update\(users\)/g)];
      expect(updates.length, `${name} should contain user updates to check`).toBeGreaterThan(0);
      for (const match of updates) {
        const block = source.slice(match.index!, match.index! + 700);
        const setBlock = block.slice(0, block.indexOf(".where(") >= 0 ? block.indexOf(".where(") : block.length);
        expect(setBlock, `${name} update at ${match.index} must not set referralCode`).not.toMatch(/referralCode/);
        expect(setBlock, `${name} update at ${match.index} must not set referredBy`).not.toMatch(/referredBy/);
      }
    }
    const localAuth = readFileSync(join(SRC, "localAuth.ts"), "utf8");
    /*
     * Signup's code is minted SERVER-SIDE, never taken from the request.
     *
     * This used to pin the exact line `const referralCode = await
     * generateUniqueReferralCode()`. Signup now inserts the user without a code
     * and calls `ensureReferralCode(userId)` immediately afterwards, because
     * `referral_code` gained a unique index and generating the code inline meant a
     * collision raised a unique violation on the user INSERT — failing a valid
     * registration over a promotional code clash.
     *
     * The property under test is unchanged and is what is asserted: the value
     * comes from a server-side generator, and the signup insert does not set
     * `referralCode` from anything the caller supplied.
     */
    expect(localAuth).toMatch(/await ensureReferralCode\(userId\)/);
    /*
     * The request's `referralCode` is destructured under a DIFFERENT name and may
     * only ever reach `referredBy` — the code they were referred BY, which is
     * legitimately caller-supplied. It must never be assigned to the new account's
     * own `referralCode`.
     */
    expect(localAuth).toMatch(/referralCode: incomingReferralCode,/);
    expect(localAuth).toMatch(/const referredBy = incomingReferralCode\?\.trim\(\)\.toUpperCase\(\) \|\| null;/);
    expect(localAuth).not.toMatch(/referralCode: incomingReferralCode\b(?!,)/);

    const signupInsert = localAuth.slice(
      localAuth.indexOf("userId = generateId();"),
      localAuth.indexOf("await ensureReferralCode(userId);"),
    );
    expect(signupInsert.length).toBeGreaterThan(100);
    // referredBy IS from the request — that is the code they were referred BY,
    // which is legitimately caller-supplied. Their OWN code must not be.
    expect(signupInsert).not.toMatch(/\breferralCode\b/);
  });

  it("2. self-referral is blocked", async () => {
    const user = await makeUser({ bvn: true });
    await referral.registerReferral(user.id, user.code);
    const rows = await client.query(`SELECT id FROM referrals WHERE referee_id = $1`, [user.id]);
    expect(rows.rows).toHaveLength(0);
  });

  it("2b. self-referral is blocked regardless of code casing or padding", async () => {
    const user = await makeUser({ bvn: true });
    await referral.registerReferral(user.id, `  ${user.code.toLowerCase()}  `);
    const rows = await client.query(`SELECT id FROM referrals WHERE referee_id = $1`, [user.id]);
    expect(rows.rows).toHaveLength(0);
  });

  it("3. one referral per referee, enforced by the unique index", async () => {
    const first = await makeUser();
    const second = await makeUser();
    const referee = await makeUser({ bvn: true });

    await referral.registerReferral(referee.id, first.code);
    // A second attempt with a DIFFERENT referrer must not create a second row,
    // and must not repoint the existing one.
    await referral.registerReferral(referee.id, second.code);

    const rows = await client.query<any>(`SELECT referrer_id FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].referrer_id).toBe(first.id);
  });

  it("3b. the unique index rejects a direct duplicate insert", async () => {
    const a = await makeUser();
    const b = await makeUser();
    const referee = await makeUser();
    await client.query(`INSERT INTO referrals (referrer_id, referee_id) VALUES ($1, $2)`, [a.id, referee.id]);
    await expect(
      client.query(`INSERT INTO referrals (referrer_id, referee_id) VALUES ($1, $2)`, [b.id, referee.id]),
    ).rejects.toThrow();
  });

  it("4. the reward amount comes from the server and cannot be supplied by a caller", async () => {
    // payReferral's only inputs are the referral id and the actor. There is no
    // amount parameter to inflate, and the figure is read off the referral row
    // which was frozen from the control at earn time.
    expect(referral.payReferral.length).toBe(2);
    expect(referralSource).toMatch(/opts: \{ approvedBy: string \}/);

    const { referrer, referee, referralId } = await makeQualifiedPair(500);
    await referral.checkAndProcessMilestone(referee.id);
    // Even if the control is tampered with after earning, the frozen amount wins.
    await setControl("referral_cash_reward_ngn", "1000000");
    await referral.payReferral(referralId, { approvedBy: "admin-1" });
    expect(await balanceOf(referrer.walletId!)).toBe("500.00");
  });

  it("4b. a zero or missing frozen amount pays nothing rather than a default", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    const r = await client.query<{ id: number }>(
      `INSERT INTO referrals (referrer_id, referee_id, status, referrer_reward_ngn, referee_reward_ngn, earned_at)
       VALUES ($1, $2, 'earned', '0.00', '0.00', now()) RETURNING id`,
      [referrer.id, referee.id],
    );
    const result = await referral.payReferral(r.rows[0].id, { approvedBy: "admin-1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("NO_AMOUNT");
    expect(await balanceOf(referrer.walletId!)).toBe("0.00");
  });

  it("5. approving a referral is not reachable by a non-admin", () => {
    const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
    for (const path of [
      '"/api/admin/referrals/:id/approve"',
      '"/api/admin/referrals/:id/reject"',
      '"/api/admin/referrals/approve-batch"',
    ]) {
      const idx = routes.indexOf(path);
      expect(idx, `${path} must be registered`).toBeGreaterThan(-1);
      const decl = routes.slice(idx, idx + 200);
      // The same guard stack as the admin balance-adjust money route.
      expect(decl, `${path} must require authentication`).toMatch(/isAuthenticated/);
      expect(decl, `${path} must require an admin`).toMatch(/isAdminMiddleware/);
      expect(decl, `${path} must require a finance admin`).toMatch(/isFinanceAdminMiddleware/);
    }
    // The read-only routes are admin-guarded too.
    for (const path of ['"/api/admin/referrals/summary"', '"/api/admin/referrals/search"', '"/api/admin/referrals"']) {
      const idx = routes.indexOf(path);
      expect(idx, `${path} must be registered`).toBeGreaterThan(-1);
      const decl = routes.slice(idx, idx + 160);
      expect(decl).toMatch(/isAuthenticated/);
      expect(decl).toMatch(/isAdminMiddleware/);
    }
  });

  it("an unknown referral code is ignored and never throws", async () => {
    const referee = await makeUser({ bvn: true });
    await expect(referral.registerReferral(referee.id, "PPNOPE00")).resolves.toBeUndefined();
    const rows = await client.query(`SELECT id FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(rows.rows).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Reporting
// ─────────────────────────────────────────────────────────────────────────────

describe("reporting", () => {
  it("summarises earned, paid, outstanding and remaining budget", async () => {
    const paid = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(paid.referee.id);
    await referral.payReferral(paid.referralId, { approvedBy: "admin-1" });

    const waiting = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(waiting.referee.id);

    const stillPending = await makeUser();
    const pendingReferee = await makeUser({ bvn: false });
    await referral.registerReferral(pendingReferee.id, stillPending.code);

    const summary = await referral.getReferralSummary();
    expect(summary.counts.paid).toBe(1);
    expect(summary.counts.earned).toBe(1);
    expect(summary.counts.pending).toBe(1);
    expect(summary.counts.total).toBe(3);
    expect(summary.totalPaidNgn).toBe(1000);
    expect(summary.outstandingNgn).toBe(1000);
    expect(summary.rewardPerSideNgn).toBe(500);
    expect(summary.autoPayoutEnabled).toBe(false);
    expect(summary.budgetCapNgn).toBe(1000000);
    expect(summary.budgetSpentNgn).toBe(1000);
    expect(summary.budgetRemainingNgn).toBe(999000);
  });

  it("never reports a negative remaining budget", async () => {
    await setControl("referral_cash_budget_cap_ngn", "100");
    await setControl("referral_cash_paid_ngn", "5000");
    const summary = await referral.getReferralSummary();
    expect(summary.budgetRemainingNgn).toBe(0);
  });

  it("gives a customer their own earned-vs-paid naira split", async () => {
    const a = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(a.referee.id);
    await referral.payReferral(a.referralId, { approvedBy: "admin-1" });

    // A second referee for the SAME referrer, left awaiting review.
    const secondReferee = await makeUser({ bvn: true });
    await referral.registerReferral(secondReferee.id, a.referrer.code);
    await fund(secondReferee.walletId!, "1000.00");
    await referral.checkAndProcessMilestone(secondReferee.id);

    const stats = await referral.getUserReferralStats(a.referrer.id);
    expect(stats.paid).toBe(1);
    expect(stats.paidNgn).toBe(500);      // the referrer's own side only
    expect(stats.earned).toBe(1);
    expect(stats.earnedNgn).toBe(500);
  });

  it("resolves a referral code to its owner and their signups", async () => {
    const { referrer, referee } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);

    const result = await referral.findReferralsByCode(referrer.code.toLowerCase());
    expect(result.owner?.id).toBe(referrer.id);
    expect(result.owner?.referralCode).toBe(referrer.code);
    expect(result.referrals).toHaveLength(1);
    expect(result.referrals[0].referee_id).toBe(referee.id);
    expect(result.referrals[0].status).toBe("earned");
    expect(result.referrals[0].referee_email).toBe(`${referee.id}@test.local`);
  });

  it("returns no owner for an unknown or blank code", async () => {
    expect((await referral.findReferralsByCode("PPNOPE00")).owner).toBeNull();
    expect((await referral.findReferralsByCode("   ")).owner).toBeNull();
  });

  it("filters the admin list by status", async () => {
    const paid = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(paid.referee.id);
    await referral.payReferral(paid.referralId, { approvedBy: "admin-1" });

    const waiting = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(waiting.referee.id);

    expect(await referral.listReferrals({ status: "earned" })).toHaveLength(1);
    expect(await referral.listReferrals({ status: "paid" })).toHaveLength(1);
    expect(await referral.listReferrals({ status: "rejected" })).toHaveLength(0);
    expect(await referral.listReferrals({})).toHaveLength(2);
    // An unrecognised status must not silently become "no filter".
    expect(await referral.listReferrals({ status: "nonsense" })).toHaveLength(2);
  });
});

describe("schema", () => {
  /*
   * The PGlite fixture above is hand-written DDL, so it can drift from the real
   * Drizzle schema — and a column that exists here but not in production (or the
   * reverse) would make this whole suite pass while the deployed payout fails on
   * an undefined column. This asserts the two agree on the referrals table.
   */
  it("the test fixture declares exactly the referrals columns the schema does", async () => {
    const schemaSource = readFileSync(
      join(SRC, "..", "..", "..", "lib", "db", "src", "schema", "schema.ts"),
      "utf8",
    );
    const table = schemaSource.slice(
      schemaSource.indexOf('export const referrals = pgTable('),
      schemaSource.indexOf("export type Referral ="),
    );
    // Physical column names, e.g. text("referrer_id") → referrer_id.
    const declared = [...table.matchAll(/\b(?:serial|text|integer|timestamp|numeric|boolean|varchar)\("([a-z_]+)"/g)]
      .map((m) => m[1]);
    expect(declared.length).toBeGreaterThan(15);

    const live = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'referrals'`,
    );
    const actual = live.rows.map((r) => r.column_name).sort();
    expect(actual).toEqual([...new Set(declared)].sort());
  });

  it("declares every column the payout engine writes", () => {
    const schemaSource = readFileSync(
      join(SRC, "..", "..", "..", "lib", "db", "src", "schema", "schema.ts"),
      "utf8",
    );
    for (const column of [
      "referrer_reward_ngn", "referee_reward_ngn", "earned_at",
      "approved_at", "approved_by", "paid_at",
      "rejected_at", "rejected_by", "rejection_reason",
      "referrer_transaction_id", "referee_transaction_id",
    ]) {
      expect(schemaSource, `schema must declare ${column}`).toContain(`"${column}"`);
    }
    // The legacy columns are retained, not dropped.
    expect(schemaSource).toContain('"tokens_awarded"');
    expect(schemaSource).toContain('"completed_at"');
  });
});

describe("status lifecycle", () => {
  it("exposes exactly the documented statuses", () => {
    expect(referral.REFERRAL_STATUSES).toEqual(["pending", "earned", "paid", "rejected", "completed"]);
    expect(referral.isReferralStatus("earned")).toBe(true);
    expect(referral.isReferralStatus("settled")).toBe(false);
  });

  it("treats paid, rejected and legacy-completed as terminal", () => {
    expect(referral.TERMINAL_STATUSES).toEqual(["paid", "rejected", "completed"]);
  });
});

describe("storage.creditWallet transaction participation", () => {
  it("joins a caller's transaction, so a later failure rolls the credit back", async () => {
    const user = await makeUser();
    await expect(
      testDb.transaction(async (tx) => {
        /*
         * `DbTransaction` is deliberately bound to the production node-postgres
         * driver so the money path keeps full schema typing on `tx.update(wallets)`.
         * This suite runs the same code on PGlite, whose transaction handle is
         * structurally equivalent but not assignable, so the cast lives here
         * rather than being paid for by widening the production type to `any`.
         */
        await storage.creditWallet(user.walletId!, 250, "Test credit", "credit", {
          tx: tx as unknown as DbTransaction,
        });
        // The balance is visible inside the transaction...
        const mid = await tx
          .select({ balance: schema.wallets.balance })
          .from(schema.wallets)
          .where(eq(schema.wallets.id, user.walletId!));
        expect(mid[0].balance).toBe("250.00");
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");

    // ...and gone after the rollback. This is what makes a two-sided payout
    // all-or-nothing rather than two independent commits.
    expect(await balanceOf(user.walletId!)).toBe("0.00");
    const txs = await client.query(`SELECT id FROM transactions WHERE to_wallet_id = $1`, [user.walletId]);
    expect(txs.rows).toHaveLength(0);
  });

  it("still opens its own transaction when no handle is passed", async () => {
    const user = await makeUser();
    const { wallet } = await storage.creditWallet(user.walletId!, 100, "Standalone credit");
    expect(wallet.balance).toBe("100.00");
    expect(await balanceOf(user.walletId!)).toBe("100.00");
  });
});


/**
 * The programme's master switch.
 *
 * The operator asked for a single control that stops the promotion and starts it again.
 * "Stops" has to mean both halves — nothing new accrues, and nothing already accrued can
 * be paid — because a switch that only stopped one of them would either keep promising
 * rewards it will not pay, or keep paying for a promotion that is supposedly closed.
 *
 * It is checked at two choke points, and these tests cover both, plus every route into
 * the paying one: a single approval, the batch route, and auto-payout.
 */
describe("the referral programme can be switched off and on", () => {
  it("is ON by default, so introducing the switch did not pause a live promotion", async () => {
    // Nothing seeded: the control row is absent and the default has to be ON.
    expect(await getControlValue("referral_enabled")).toBeNull();
    expect(await referral.isReferralProgrammeEnabled()).toBe(true);
  });

  it("earns nothing while it is off", async () => {
    await setControl("referral_enabled", "false");
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId!, "1000.00");

    await referral.checkAndProcessMilestone(referee.id);

    const row = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    // Still pending — NOT rejected. A pause must not destroy a reward somebody has
    // legitimately qualified for; it just does not settle it yet.
    expect(row.rows[0].status).toBe("pending");
  });

  it("still records the relationship while off, so nothing is lost", async () => {
    // The code was shared before the pause; who referred whom is history worth keeping.
    await setControl("referral_enabled", "false");
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);

    const row = await client.query<any>(
      `SELECT referrer_id, status FROM referrals WHERE referee_id = $1`,
      [referee.id],
    );
    expect(row.rows[0].referrer_id).toBe(referrer.id);
    expect(row.rows[0].status).toBe("pending");
  });

  it("settles a referral that qualified during the pause once it is switched back on", async () => {
    await setControl("referral_enabled", "false");
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId!, "1000.00");
    await referral.checkAndProcessMilestone(referee.id);

    await setControl("referral_enabled", "true");
    await referral.checkAndProcessMilestone(referee.id);

    const row = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(row.rows[0].status).toBe("earned");
  });

  it("refuses to pay an already-earned referral while off, and moves no money", async () => {
    const { referrer, referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);
    const before = { referrer: await balanceOf(referrer.walletId!), referee: await balanceOf(referee.walletId!) };

    await setControl("referral_enabled", "false");
    const result = await referral.payReferral(referralId, { approvedBy: "admin-1" });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("PROGRAMME_DISABLED");
      // The message has to tell the operator what to do about it.
      expect(result.message).toContain("switched off");
    }
    expect(await balanceOf(referrer.walletId!)).toBe(before.referrer);
    expect(await balanceOf(referee.walletId!)).toBe(before.referee);
    expect((await getReferralRow(referralId)).status).toBe("earned");
  });

  it("does not advance the budget counter on a refused payout", async () => {
    const { referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);
    await setControl("referral_cash_paid_ngn", "0");

    await setControl("referral_enabled", "false");
    await referral.payReferral(referralId, { approvedBy: "admin-1" });

    expect(await getControlNgn("referral_cash_paid_ngn")).toBe(0);
  });

  it("blocks auto-payout too, not just an operator's click", async () => {
    await setControl("referral_auto_payout", "true");
    await setControl("referral_enabled", "false");
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId!, "1000.00");

    await referral.checkAndProcessMilestone(referee.id);

    expect(await balanceOf(referrer.walletId!)).toBe("0.00");
    expect(await balanceOf(referee.walletId!)).toBe("0.00");
  });

  it("pays normally once it is switched back on", async () => {
    const { referrer, referee, referralId } = await makeQualifiedPair();
    await referral.checkAndProcessMilestone(referee.id);
    await setControl("referral_enabled", "false");
    expect((await referral.payReferral(referralId, { approvedBy: "admin-1" })).ok).toBe(false);

    await setControl("referral_enabled", "true");
    const result = await referral.payReferral(referralId, { approvedBy: "admin-1" });

    expect(result.ok).toBe(true);
    expect(await balanceOf(referrer.walletId!)).toBe("500.00");
    expect(await balanceOf(referee.walletId!)).toBe("500.00");
  });

  it("treats the switch as a boolean the admin control route can set", async () => {
    // The value arrives as text from PATCH /api/admin/controls/:key.
    for (const [raw, expected] of [["true", true], ["1", true], ["false", false], ["0", false]] as const) {
      await setControl("referral_enabled", raw);
      expect(await referral.isReferralProgrammeEnabled(), raw).toBe(expected);
    }
  });
});

/**
 * Both sides must qualify before either is credited.
 *
 * Only the referee used to be checked. Since both sides are paid, that let an
 * unverified account collect ₦500 for every friend it recruited without ever completing
 * identity verification itself — and the referrer side needs no funding, so it was the
 * cheap half of a referral farm.
 */
describe("both parties must qualify", () => {
  it("credits nobody while the REFERRER is unverified", async () => {
    const referrer = await makeUser({ bvn: false });
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId!, "1000.00");

    await referral.checkAndProcessMilestone(referee.id);

    const row = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(row.rows[0].status).toBe("pending");
    expect(await balanceOf(referrer.walletId!)).toBe("0.00");
    expect(await balanceOf(referee.walletId!)).toBe("0.00");
  });

  it("credits nobody while the REFEREE is unverified, as before", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: false });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId!, "1000.00");

    await referral.checkAndProcessMilestone(referee.id);

    const row = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(row.rows[0].status).toBe("pending");
  });

  it("refuses to pay a reward into a suspended referrer's wallet", async () => {
    const referrer = await makeUser({ suspended: true });
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId!, "1000.00");

    await referral.checkAndProcessMilestone(referee.id);

    const row = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(row.rows[0].status).toBe("pending");
  });

  it("earns as soon as both sides are verified", async () => {
    const referrer = await makeUser({ bvn: false });
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId!, "1000.00");
    await referral.checkAndProcessMilestone(referee.id);

    await client.query(`UPDATE users SET bvn_verified = true WHERE id = $1`, [referrer.id]);
    await referral.checkAndProcessMilestone(referee.id);

    const row = await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id]);
    expect(row.rows[0].status).toBe("earned");
  });

  it("settles from the REFERRER's side when they are the one who verifies last", async () => {
    /*
     * The reason `recheckReferralsForReferrer` exists. Every other trigger fires on the
     * referee's activity — their BVN, their funding — so a referral waiting only on the
     * referrer's verification would never be looked at again and would sit pending
     * forever.
     */
    const referrer = await makeUser({ bvn: false });
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId!, "1000.00");
    await referral.checkAndProcessMilestone(referee.id);
    expect((await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id])).rows[0].status)
      .toBe("pending");

    // The referrer verifies. Nothing about the referee changes.
    await client.query(`UPDATE users SET bvn_verified = true WHERE id = $1`, [referrer.id]);
    await referral.recheckReferralsForReferrer(referrer.id);

    expect((await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id])).rows[0].status)
      .toBe("earned");
  });

  it("settles several of one referrer's pending referrals at once", async () => {
    const referrer = await makeUser({ bvn: false });
    const first = await makeUser({ bvn: true });
    const second = await makeUser({ bvn: true });
    for (const referee of [first, second]) {
      await referral.registerReferral(referee.id, referrer.code);
      await fund(referee.walletId!, "1000.00");
      await referral.checkAndProcessMilestone(referee.id);
    }

    await client.query(`UPDATE users SET bvn_verified = true WHERE id = $1`, [referrer.id]);
    await referral.recheckReferralsForReferrer(referrer.id);

    const rows = await client.query<any>(
      `SELECT status FROM referrals WHERE referrer_id = $1`, [referrer.id],
    );
    expect(rows.rows.map((r: any) => r.status)).toEqual(["earned", "earned"]);
  });

  it("does nothing on the referrer re-check while the programme is off", async () => {
    await setControl("referral_enabled", "false");
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId!, "1000.00");

    await referral.recheckReferralsForReferrer(referrer.id);

    expect((await client.query<any>(`SELECT status FROM referrals WHERE referee_id = $1`, [referee.id])).rows[0].status)
      .toBe("pending");
  });
});
