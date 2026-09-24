import { pool } from "./db.js";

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

const CONTROLS: [string, string, string][] = [
  ["referral_cash_reward_ngn", "500", "Cash reward per side for a completed referral, in naira"],
  ["referral_cash_budget_cap_ngn", "1000000", "Total naira the referral programme may pay out"],
  ["referral_cash_paid_ngn", "0", "Running total of referral cash paid, in naira"],
  ["referral_auto_payout", "false", "Pay earned referrals immediately instead of queueing for approval"],
  ["referral_funding_threshold_ngn", "1000", "Minimum wallet credit that qualifies a referral"],
  ["referral_enabled", "true", "Master switch for the referral programme: OFF stops earning and paying"],
];

export async function runReferralCashMigration(): Promise<void> {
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

  await pool.query(`CREATE INDEX IF NOT EXISTS referrals_status_idx ON referrals (status)`);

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

async function backfillReferralCodes(): Promise<void> {
  const { rows: userTable } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'users'`,
  );
  if (userTable.length === 0) {
    console.log("[Migration] users table absent — skipping referral-code backfill");
    return;
  }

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

  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_unique_idx
       ON users (referral_code)
     WHERE referral_code IS NOT NULL`,
  );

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
