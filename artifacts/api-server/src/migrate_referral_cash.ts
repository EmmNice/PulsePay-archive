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
  /*
   * The master switch, seeded ON.
   *
   * Unlike `referral_auto_payout` — which is seeded OFF so money never moves unattended
   * — this one is seeded ON because the promotion is already running. Seeding it OFF
   * would pause a live programme as a side effect of a deploy, which is the operator's
   * decision to make and not this migration's.
   */
  ["referral_enabled", "true", "Master switch for the referral programme: OFF stops earning and paying"],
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

  await backfillReferralCodes();

  console.log("[Migration] Referral cash-reward columns and controls ready");
}

/**
 * Give every existing account a referral code, and make the column unique.
 *
 * ## The bug this closes
 *
 * `users.referral_code` was populated in exactly one place: the signup handler.
 * So an account only has a code if it was created by that specific code path
 * after the referral feature shipped. Everyone who registered earlier, every
 * account created by a seed or by an admin, and anyone who arrived through the
 * OIDC/social route has `referral_code = NULL` — permanently, because nothing
 * ever revisited the column.
 *
 * `GET /api/user/referral` returned that NULL faithfully and the apps rendered
 * "No referral code found". The screen was never broken; there was no code.
 *
 * The route now mints one lazily on read, which self-heals any account that
 * opens the screen. This backfill exists because that is not sufficient on its
 * own: a referral code has to work when SOMEBODY ELSE uses it. A friend
 * following `?ref=PPXXXXXX`, and the admin console's code lookup, both resolve
 * the code against this column — and neither runs as the owner, so neither can
 * trigger the owner's lazy mint. Until the owner happens to open the referral
 * screen, their code would not exist to be redeemed.
 *
 * ## Why the unique index matters
 *
 * There was none. `generateUniqueReferralCode` checks availability with a SELECT
 * and then writes, which is a time-of-check/time-of-use race: two concurrent
 * signups can both observe the same code as free and both take it. The database
 * would accept that, and `registerReferral` resolves a code with a single-row
 * read — so of two people sharing a code, one silently stops earning referrals
 * and which one depends on row order. The index turns that race into a
 * retryable error instead of quiet misattribution of real money.
 *
 * Duplicates are cleared before the index is created, oldest account keeping the
 * code: it is the one most likely to have already shared it.
 */
async function backfillReferralCodes(): Promise<void> {
  const { rows: userTable } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'users'`,
  );
  if (userTable.length === 0) {
    console.log("[Migration] users table absent — skipping referral-code backfill");
    return;
  }

  /*
   * Clear duplicates before the unique index is built, keeping the earliest
   * account. A NULL here is recoverable — the account is re-issued a fresh code
   * by the backfill below — whereas failing to create the index would leave the
   * race permanently open.
   */
  const deduped = await pool.query(`
    UPDATE users
       SET referral_code = NULL
     WHERE referral_code IS NOT NULL
       AND id <> (
         SELECT u2.id FROM users u2
          WHERE u2.referral_code = users.referral_code
          ORDER BY u2.created_at ASC NULLS LAST, u2.id ASC
          LIMIT 1
       )
  `);
  if ((deduped.rowCount ?? 0) > 0) {
    console.warn(
      `[Migration] Cleared ${deduped.rowCount} duplicate referral code(s) before adding the unique index — ` +
      "affected accounts are being issued fresh codes.",
    );
  }

  // Partial: NULL is not a value, and many accounts legitimately have none yet.
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_unique_idx
       ON users (referral_code)
     WHERE referral_code IS NOT NULL`,
  );

  /*
   * Issue codes to every account still missing one.
   *
   * Done in SQL rather than by calling generateUniqueReferralCode() per user:
   * that helper costs a round trip per candidate, and this runs on every boot,
   * so an N+1 over the whole user table would grow into real startup latency.
   *
   * The alphabet is the same one the application uses — no 0/1/I/O — so a code
   * issued here is indistinguishable from one issued at signup and can be read
   * aloud without ambiguity. Collisions raise unique_violation against the index
   * just created and are retried per user.
   */
  const backfilled = await pool.query(`
    DO $$
    DECLARE
      alphabet  constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      target    record;
      candidate text;
      tries     int;
      issued    int := 0;
    BEGIN
      FOR target IN SELECT id FROM users WHERE referral_code IS NULL LOOP
        tries := 0;
        LOOP
          candidate := 'PP';
          FOR i IN 1..6 LOOP
            candidate := candidate || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1);
          END LOOP;
          BEGIN
            UPDATE users
               SET referral_code = candidate
             WHERE id = target.id
               AND referral_code IS NULL;
            issued := issued + 1;
            EXIT;
          EXCEPTION WHEN unique_violation THEN
            tries := tries + 1;
            -- Give up on this account rather than spinning; the route's lazy
            -- mint will retry on the customer's next visit.
            IF tries >= 10 THEN EXIT; END IF;
          END;
        END LOOP;
      END LOOP;
      IF issued > 0 THEN
        RAISE NOTICE 'Issued referral codes to % existing account(s)', issued;
      END IF;
    END $$;
  `);
  void backfilled;

  const { rows: remaining } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM users WHERE referral_code IS NULL`,
  );
  const stillNull = remaining[0]?.n ?? 0;
  if (stillNull > 0) {
    console.warn(`[Migration] ${stillNull} account(s) still have no referral code — will be issued on next read`);
  } else {
    console.log("[Migration] Every account has a referral code");
  }
}
