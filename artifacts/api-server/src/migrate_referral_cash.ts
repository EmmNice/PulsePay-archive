/**
 * Referral cash-reward columns, and the control rows the payout reads.
 *
 * ## Why this file has to exist
 *
 * The referral reward changed from three free-transfer tokens to ₦500 cash for each
 * side, paid on operator approval. That needed eleven new columns on `referrals`.
 *
 * Adding them to `lib/db/src/schema/schema.ts` is necessary and NOT sufficient: the
 * Drizzle schema is the type-level source of truth, but nothing applies it to the
 * production database. `railway.toml` builds and then starts the server — there is no
 * `drizzle-kit push` in the build or the start command. Schema changes reach production
 * exactly one way in this codebase: a hand-written idempotent module here, invoked from
 * `app.ts` at boot. That is what `migrate_account_security.ts`, `migrate_card_fx.ts` and
 * the fifteen others are.
 *
 * Without this file the schema and the database disagree the moment this deploys.
 * Drizzle would build `INSERT ... referrer_reward_ngn` and Postgres would reject the
 * whole statement, so the milestone would throw — and `checkAndProcessMilestone`
 * catches and logs rather than propagating, by design, because a reward failure must
 * not break the BVN verification or the wallet funding that triggered it. So the
 * failure mode is silent: referrals would sit at `pending` forever, nobody would be
 * paid, and the only trace would be a log line.
 *
 * ## Why this is NOT fatal on failure
 *
 * Unlike the account-security migration, no money-movement control reads these columns.
 * A referral that cannot be recorded is a promotional feature that does not work; it is
 * not a debit that escapes a limit check. Refusing to boot the whole bank over a bonus
 * table would be the wrong trade, so `app.ts` logs and continues — but it logs loudly,
 * because the symptom is otherwise invisible.
 *
 * Every statement is `IF NOT EXISTS` and safe to re-run on every boot.
 */
import { pool } from "./db.js";

/**
 * The columns, in the order they are read.
 *
 * `numeric(12,2)` for the amounts, matching `wallets.balance` and every other money
 * column in this schema. Not float — a reward is credited to a wallet, and binary
 * floating point cannot represent 0.01, which is how a bonus ends up a kobo out and
 * an integrity check later reports a wallet that does not reconcile.
 *
 * The two amount columns are NOT NULL DEFAULT '0.00' so a legacy row reads as owing
 * nothing rather than as owing NULL, which would propagate into the payout arithmetic
 * as NULL and credit nothing while still marking the referral paid.
 */
const COLUMNS: [string, string][] = [
  ["referrer_reward_ngn", "numeric(12,2) NOT NULL DEFAULT '0.00'"],
  ["referee_reward_ngn", "numeric(12,2) NOT NULL DEFAULT '0.00'"],
  ["earned_at", "timestamp"],
  ["approved_at", "timestamp"],
  ["approved_by", "text"],
  ["paid_at", "timestamp"],
  ["rejected_at", "timestamp"],
  ["rejected_by", "text"],
  ["rejection_reason", "text"],
  ["referrer_transaction_id", "integer"],
  ["referee_transaction_id", "integer"],
];

/**
 * The operator controls the payout reads, with their defaults.
 *
 * Seeded here rather than relied upon to exist, because every one of them is read with
 * a COALESCE fallback in SQL — which means a missing row is indistinguishable from a
 * deliberately-set value and the operator's admin panel would show a number nobody
 * chose. Seeding makes the current policy visible and editable on day one.
 *
 * `referral_auto_payout` defaults to **false**. Money does not move unattended until
 * somebody decides it should; the customer asked for the two-step control precisely so
 * that the default is a queue and not a disbursement.
 *
 * `ON CONFLICT DO NOTHING` so a re-run never resets a value the operator has changed.
 */
const CONTROLS: [string, string, string][] = [
  ["referral_cash_reward_ngn", "500", "Cash reward per side for a completed referral, in naira"],
  ["referral_cash_budget_cap_ngn", "1000000", "Total naira the referral programme may pay out"],
  ["referral_cash_paid_ngn", "0", "Running total of referral cash paid, in naira"],
  ["referral_auto_payout", "false", "Pay earned referrals immediately instead of queueing for approval"],
  ["referral_funding_threshold_ngn", "1000", "Minimum wallet credit that qualifies a referral"],
];

export async function runReferralCashMigration(): Promise<void> {
  /*
   * `referrals` predates this change, so the table itself is not created here — but it
   * is checked, because on a fresh database the Drizzle push may not have run and
   * ALTER TABLE on a missing table would throw where this can simply do nothing.
   */
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'referrals'`,
  );
  if (rows.length === 0) {
    console.log("[Migration] referrals table absent — skipping cash-reward columns");
    return;
  }

  for (const [name, definition] of COLUMNS) {
    await pool.query(`ALTER TABLE referrals ADD COLUMN IF NOT EXISTS ${name} ${definition}`);
  }

  /*
   * The operator queue is read by status on every admin page load, and the milestone
   * path looks up a referee's pending row on every BVN verification and every wallet
   * credit. Both are status-filtered, so this index carries both.
   */
  await pool.query(`CREATE INDEX IF NOT EXISTS referrals_status_idx ON referrals (status)`);

  /*
   * Backfill `earned_at` for rows already settled under the token scheme.
   *
   * These are `status = 'completed'`, which the cash engine treats as a legacy terminal
   * state and never writes again. They are deliberately NOT given a cash amount: paying
   * ₦500 for a referral that was settled with tokens would retroactively owe money that
   * was never promised and never budgeted. Only the timestamp is carried across, so the
   * admin list can order every referral by when it was earned regardless of scheme.
   */
  await pool.query(`
    UPDATE referrals
       SET earned_at = completed_at
     WHERE status = 'completed'
       AND earned_at IS NULL
       AND completed_at IS NOT NULL
  `);

  for (const [key, value, description] of CONTROLS) {
    await pool.query(
      `INSERT INTO bank_controls (key, value, description)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO NOTHING`,
      [key, value, description],
    );
  }

  console.log("[Migration] Referral cash-reward columns and controls ready");
}
