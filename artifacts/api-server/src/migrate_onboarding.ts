/**
 * Staged onboarding: columns, the contact-verification table, and the backfill.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * Registration collected a name, an email, a phone and a password, then dropped
 * the customer at the dashboard. 9PSB `open_wallet` needs a date of birth, a
 * gender and an address, so the first thing a customer wanted to do — generate
 * their account — was also the first thing that failed. Those details are now
 * required to finish onboarding.
 *
 * THE BACKFILL IS THE IMPORTANT PART
 * ─────────────────────────────────────────────────────────────────────────────
 * `onboarding_step` defaults to 'ACCOUNT'. Applied naively, every existing
 * customer would wake up at step one of a flow they finished months ago, and the
 * dashboard would refuse to render for them. So every user who already exists is
 * moved to 'COMPLETE' in the same statement that adds the column.
 *
 * That is also why `phone_verified` and `onboarding_step` are separate: existing
 * customers were never asked to prove their phone, and asserting they had would be
 * a lie written into the compliance record. They are COMPLETE without being
 * phone-verified, and nothing gates on `phone_verified` retroactively.
 *
 * Every statement is idempotent — safe on a fresh database, a partially-migrated
 * one, or one already migrated. Must run before `drizzle-kit push`.
 */
import { pool } from "./db.js";

/** Additive columns on `users`. All nullable or defaulted — no table rewrite. */
const USER_COLUMNS: Array<{ name: string; type: string }> = [
  { name: "onboarding_step", type: "varchar DEFAULT 'ACCOUNT' NOT NULL" },
  { name: "email_verified_at", type: "timestamp" },
  { name: "phone_verified", type: "boolean DEFAULT false NOT NULL" },
  { name: "phone_verified_at", type: "timestamp" },
  { name: "terms_accepted_at", type: "timestamp" },
  { name: "terms_version", type: "varchar" },
  { name: "terms_accepted_ip", type: "varchar" },
  { name: "street_address", type: "text" },
  { name: "city", type: "varchar" },
  { name: "state", type: "varchar" },
  { name: "lga", type: "varchar" },
  /*
   * Postcode, required by the USD card issuer and by nothing else. 9PSB asks for no postcode in any
   * of its payloads, so naira banking never needed one and this column did not exist — which is why
   * every Swerv card KYC was refused. Nullable: the overwhelming majority of existing rows will not
   * have one until the customer next opens the profile step.
   */
  { name: "postal_code", type: "varchar" },
  /*
   * How the postcode above was obtained. Nullable, and left null for every existing row on
   * purpose: those values were typed on the profile screen, but this column did not exist to
   * record it, and back-filling 'USER_ENTERED' across them would assert an audit fact we
   * cannot actually evidence. Null means "recorded before we tracked this", which is true.
   */
  { name: "postal_code_source", type: "varchar" },
  { name: "date_of_birth_source", type: "varchar" },
];

export async function runOnboardingMigrations(): Promise<void> {
  const { rows: usersTable } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'users'`,
  );
  if (usersTable.length === 0) {
    console.log("[Onboarding migration] users table absent — skipping.");
    return;
  }

  /*
   * Detect a first run BEFORE adding the column, so the backfill can tell
   * "existing customer" from "customer who registered after this shipped".
   * Once the column exists, that distinction is gone.
   */
  const { rows: hadColumn } = await pool.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'onboarding_step'`,
  );
  const firstRun = hadColumn.length === 0;

  for (const col of USER_COLUMNS) {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}`);
  }

  if (firstRun) {
    /*
     * Grandfather everyone who already had an account.
     *
     * Deliberately EVERY existing row, not just verified ones: an unverified
     * pre-existing row is a stale signup that will either be resumed (and then
     * re-walked through the new steps from VERIFY) or never touched again.
     * Marking it COMPLETE would let it skip verification, so unverified rows are
     * put at VERIFY and verified rows at COMPLETE.
     */
    const complete = await pool.query(
      `UPDATE users SET onboarding_step = 'COMPLETE', email_verified_at = COALESCE(email_verified_at, created_at)
         WHERE is_verified = true`,
    );
    const pending = await pool.query(
      `UPDATE users SET onboarding_step = 'VERIFY' WHERE is_verified = false`,
    );
    console.log(
      `[Onboarding migration] backfilled ${complete.rowCount ?? 0} existing verified users to COMPLETE, ` +
        `${pending.rowCount ?? 0} unverified to VERIFY.`,
    );

    /*
     * Recover the structured address for anyone who completed Tier 3 before these
     * columns existed. `/api/kyc/address` stored "street, city, state" as one
     * string; the trailing segment is the state and is the only part we can
     * reclaim with confidence. Street and city are left null rather than guessed —
     * a wrong split would put a customer's city in their street line on a KYC
     * submission, which is worse than an empty field the customer can fill in.
     */
    const addr = await pool.query(
      `UPDATE users SET state = trim(split_part(address, ',', 3))
         WHERE address IS NOT NULL
           AND array_length(string_to_array(address, ','), 1) = 3
           AND state IS NULL
           AND trim(split_part(address, ',', 3)) <> ''`,
    );
    console.log(`[Onboarding migration] recovered state from ${addr.rowCount ?? 0} legacy address strings.`);
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS contact_verifications (
      id           SERIAL PRIMARY KEY,
      user_id      VARCHAR NOT NULL,
      channel      VARCHAR NOT NULL,
      destination  VARCHAR NOT NULL,
      code_hash    VARCHAR NOT NULL,
      attempts     INTEGER DEFAULT 0 NOT NULL,
      expires_at   TIMESTAMP NOT NULL,
      consumed_at  TIMESTAMP,
      created_at   TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS idx_contact_verifications_user_channel ON contact_verifications (user_id, channel)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS idx_contact_verifications_expires ON contact_verifications (expires_at)`,
  );

  /*
   * PERSONAL and ADDRESS were merged into a single PROFILE step.
   *
   * A customer part-way through onboarding has one of the old values on their row.
   * `normaliseStep()` in onboarding.ts maps them at read time so the code is safe
   * without this migration, but leaving stale values in the column means every
   * future reader has to know the history — and a query written against
   * `onboarding_step` later would quietly miss those rows.
   *
   * ADDRESS mapping deserves a note: someone sitting at ADDRESS had already saved
   * their date of birth and gender, so mapping them to PROFILE asks them to
   * re-confirm two fields they have already given. That is the correct trade
   * against the alternative, which is treating them as COMPLETE with no address on
   * file — the account-generation path would then refuse them with a message about
   * a missing address and no way to supply one.
   */
  const steps = await pool.query(
    `UPDATE users SET onboarding_step = 'PROFILE'
       WHERE onboarding_step IN ('PERSONAL', 'ADDRESS')`,
  );
  if ((steps.rowCount ?? 0) > 0) {
    console.log(
      `[Onboarding migration] moved ${steps.rowCount} customer(s) from the old PERSONAL/ADDRESS steps to PROFILE.`,
    );
  }

  console.log("[Onboarding migration] onboarding columns and contact_verifications ready.");
}
