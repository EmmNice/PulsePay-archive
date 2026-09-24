import { pool } from "./db.js";

export async function runMigrations() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cmds = [
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_compliance_admin boolean NOT NULL DEFAULT false",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS transfer_pin_hash varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_attempts integer NOT NULL DEFAULT 0",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_last_failed_at timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS account_locked_until timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_manually_locked boolean NOT NULL DEFAULT false",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS forces_pin_reset boolean NOT NULL DEFAULT false",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS password_attempts integer NOT NULL DEFAULT 0",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_login_blocked boolean NOT NULL DEFAULT false",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS login_blocked_until timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_state varchar NOT NULL DEFAULT 'ACTIVE'",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_requested_at timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_effective_at timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS retention_until timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_reason text",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS erased_at timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS gender varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS place_of_birth varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet_provisioning_error text",
      `CREATE TABLE IF NOT EXISTS identity_verification_sessions (
        user_id varchar PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        transaction_ref text NOT NULL UNIQUE,
        provider_transaction_ref text,
        attempt_version integer NOT NULL DEFAULT 1,
        status varchar NOT NULL DEFAULT 'INITIATING',
        bvn_encrypted text,
        date_of_birth_encrypted text,
        phone_encrypted text,
        gender varchar,
        masked_phone varchar,
        expires_at timestamp NOT NULL,
        retry_after timestamp,
        last_error_code varchar,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      )`,
      "CREATE INDEX IF NOT EXISTS idx_identity_sessions_expires_at ON identity_verification_sessions(expires_at)",
      `CREATE TABLE IF NOT EXISTS admin_pending_actions (
        id serial PRIMARY KEY,
        action_key text NOT NULL,
        method text NOT NULL,
        path text NOT NULL,
        target_type text,
        target_id text,
        payload text NOT NULL,
        fingerprint text NOT NULL,
        reason text,
        requested_by text NOT NULL,
        requested_by_email text,
        requested_at timestamp NOT NULL DEFAULT now(),
        state text NOT NULL DEFAULT 'PENDING',
        approved_by text,
        approved_by_email text,
        approved_at timestamp,
        rejected_by text,
        rejection_reason text,
        decided_at timestamp,
        executed_at timestamp,
        expires_at timestamp NOT NULL,
        request_ip text
      )`,
      "CREATE INDEX IF NOT EXISTS idx_admin_pending_actions_state ON admin_pending_actions(state, requested_at DESC)",
      `CREATE TABLE IF NOT EXISTS admin_webauthn_credentials (
        id serial PRIMARY KEY,
        user_id text NOT NULL,
        credential_id text NOT NULL UNIQUE,
        public_key text NOT NULL,
        counter integer NOT NULL DEFAULT 0,
        device_label text,
        created_at timestamp NOT NULL DEFAULT now(),
        last_used_at timestamp,
        revoked_at timestamp
      )`,
      "CREATE INDEX IF NOT EXISTS idx_admin_webauthn_creds_user ON admin_webauthn_credentials(user_id) WHERE revoked_at IS NULL",
      `CREATE TABLE IF NOT EXISTS admin_webauthn_challenges (
        id serial PRIMARY KEY,
        user_id text NOT NULL,
        purpose text NOT NULL,
        challenge text NOT NULL,
        expires_at timestamp NOT NULL,
        consumed_at timestamp,
        created_at timestamp NOT NULL DEFAULT now()
      )`,
      "CREATE INDEX IF NOT EXISTS idx_admin_webauthn_challenges_lookup ON admin_webauthn_challenges(user_id, purpose, consumed_at)",
      "ALTER TABLE identity_verification_sessions ADD COLUMN IF NOT EXISTS provider_transaction_ref text",
      "ALTER TABLE identity_verification_sessions ADD COLUMN IF NOT EXISTS attempt_version integer NOT NULL DEFAULT 1",
      "ALTER TABLE identity_verification_sessions ALTER COLUMN bvn_encrypted DROP NOT NULL",
      "ALTER TABLE identity_verification_sessions ALTER COLUMN date_of_birth_encrypted DROP NOT NULL",
      "ALTER TABLE identity_verification_sessions ALTER COLUMN phone_encrypted DROP NOT NULL",
      "ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS archived_at timestamp",
      "ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS full_card_number_encrypted text",
      "ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS provider_status text",
      "ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS status_synced_at timestamp",
      "ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS updated_at timestamp DEFAULT now()",
      "CREATE INDEX IF NOT EXISTS idx_virtual_cards_user_archived ON virtual_cards(user_id, archived_at)",
      `INSERT INTO card_settings (key, value, description)
         VALUES ('max_live_cards_per_currency', '1',
                 'Maximum non-terminated cards a customer may hold per currency')
         ON CONFLICT (key) DO NOTHING`,
      `CREATE TABLE IF NOT EXISTS card_webhook_events (
        id serial PRIMARY KEY,
        event_key text NOT NULL UNIQUE,
        event_type text NOT NULL,
        card_id text,
        received_at timestamp NOT NULL DEFAULT now()
      )`,
      "CREATE INDEX IF NOT EXISTS idx_card_webhook_events_card ON card_webhook_events(card_id)",
      "ALTER TABLE security_events ADD COLUMN IF NOT EXISTS acknowledged_at timestamp",
      "ALTER TABLE security_events ADD COLUMN IF NOT EXISTS acknowledged_by varchar",
      "ALTER TABLE security_events ADD COLUMN IF NOT EXISTS acknowledged_note text",
      `CREATE INDEX IF NOT EXISTS security_events_unacked_idx
         ON security_events (severity, created_at DESC)
         WHERE acknowledged_at IS NULL`,
      `CREATE TABLE IF NOT EXISTS profile_change_requests (
        id serial PRIMARY KEY,
        user_id varchar NOT NULL,
        changes text NOT NULL,
        reason text NOT NULL,
        status text NOT NULL DEFAULT 'PENDING',
        review_note text,
        reviewed_by varchar,
        reviewed_at timestamp,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      )`,
      "CREATE INDEX IF NOT EXISTS profile_change_requests_user_idx ON profile_change_requests(user_id)",
      "CREATE INDEX IF NOT EXISTS profile_change_requests_status_idx ON profile_change_requests(status)",
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS document_key text",
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS document_type text",
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS authorisation_letter_key text",
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS consent_email text",
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS consent_given_at timestamp",
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS consent_statement text",
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS internal_failure_reason text",
      "DROP INDEX IF EXISTS profile_change_requests_one_pending_idx",
      `CREATE UNIQUE INDEX IF NOT EXISTS profile_change_requests_one_pending_idx
         ON profile_change_requests (user_id)
         WHERE status IN ('PENDING', 'PROCESSING')`,
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_first_name varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_middle_name varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_last_name varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_name_effective_at timestamp",
      `CREATE INDEX IF NOT EXISTS users_pending_name_due_idx
         ON users (pending_name_effective_at)
         WHERE pending_name_effective_at IS NOT NULL`,
    ];
    for (const cmd of cmds) {
      await client.query(cmd);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
