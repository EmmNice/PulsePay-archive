import { pool } from "./db.js";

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
  { name: "postal_code", type: "varchar" },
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

  const { rows: hadColumn } = await pool.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'onboarding_step'`,
  );
  const firstRun = hadColumn.length === 0;

  for (const col of USER_COLUMNS) {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}`);
  }

  if (firstRun) {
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
