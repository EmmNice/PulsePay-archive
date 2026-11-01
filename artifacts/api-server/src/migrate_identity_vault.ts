import { pool } from "./db.js";

/**
 * Identity Vault tables. Idempotent DDL mirroring `lib/db/src/schema/models/identity.ts`.
 *
 * Non-fatal at boot: no money-movement or login control reads these tables, and every write into
 * them from the onboarding path is best-effort (see `identityVault.ts`). A failure here disables the
 * vault and facial enrollment — both answer 503 — rather than stopping the bank.
 */
export const IDENTITY_VAULT_DDL: readonly string[] = [
  `
  CREATE TABLE IF NOT EXISTS identity_records (
    id                    varchar PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id               varchar NOT NULL,
    product_scope         varchar NOT NULL DEFAULT 'pulsepay'
                          CONSTRAINT identity_records_product_scope_check CHECK (product_scope = 'pulsepay'),
    kyc_tier              integer NOT NULL DEFAULT 0,
    kyc_status            varchar NOT NULL DEFAULT 'NONE',
    bvn_status            varchar NOT NULL DEFAULT 'NONE',
    bvn_last4             varchar,
    bvn_index             varchar,
    bvn_verified_at       timestamp,
    bvn_provider          varchar,
    bvn_provider_ref      varchar,
    nin_status            varchar NOT NULL DEFAULT 'NONE',
    nin_last4             varchar,
    nin_index             varchar,
    nin_verified_at       timestamp,
    nin_provider          varchar,
    nin_provider_ref      varchar,
    facial_status         varchar NOT NULL DEFAULT 'NONE',
    duplicate_flagged_at  timestamp,
    duplicate_of_user_id  varchar,
    duplicate_reviewed_user_id varchar,
    erased_at             timestamp,
    last_synced_at        timestamp DEFAULT now(),
    created_at            timestamp DEFAULT now(),
    updated_at            timestamp DEFAULT now()
  )
  `,
  `ALTER TABLE identity_records ADD COLUMN IF NOT EXISTS duplicate_reviewed_user_id varchar`,
  `ALTER TABLE identity_records ADD COLUMN IF NOT EXISTS bvn_confirmation_source varchar`,
  `ALTER TABLE identity_records ADD COLUMN IF NOT EXISTS nin_confirmation_source varchar`,
  `ALTER TABLE identity_records ADD COLUMN IF NOT EXISTS verified_profile_encrypted text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS identity_records_user_idx ON identity_records (user_id)`,
  `CREATE INDEX IF NOT EXISTS identity_records_bvn_index_idx ON identity_records (bvn_index)`,
  `CREATE INDEX IF NOT EXISTS identity_records_nin_index_idx ON identity_records (nin_index)`,
  `CREATE INDEX IF NOT EXISTS identity_records_kyc_status_idx ON identity_records (kyc_status)`,
  `
  CREATE TABLE IF NOT EXISTS identity_verification_events (
    id             varchar PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        varchar NOT NULL,
    product_scope  varchar NOT NULL DEFAULT 'pulsepay' CONSTRAINT identity_verification_events_product_scope_check CHECK (product_scope = 'pulsepay'),
    kind           varchar NOT NULL,
    provider       varchar NOT NULL,
    provider_ref   varchar,
    outcome        varchar NOT NULL,
    reason_code    varchar,
    environment    varchar NOT NULL,
    created_at     timestamp DEFAULT now()
  )
  `,
  `ALTER TABLE identity_verification_events ADD COLUMN IF NOT EXISTS confirmation_source varchar`,
  `ALTER TABLE identity_verification_events ADD COLUMN IF NOT EXISTS dedupe_key varchar`,
  `CREATE UNIQUE INDEX IF NOT EXISTS identity_events_dedupe_idx ON identity_verification_events (dedupe_key)`,
  `CREATE INDEX IF NOT EXISTS identity_events_user_idx ON identity_verification_events (user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS identity_events_outcome_idx ON identity_verification_events (outcome, created_at)`,
  `
  CREATE TABLE IF NOT EXISTS biometric_consents (
    id                varchar PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           varchar NOT NULL,
    product_scope     varchar NOT NULL DEFAULT 'pulsepay' CONSTRAINT biometric_consents_product_scope_check CHECK (product_scope = 'pulsepay'),
    purpose           varchar NOT NULL,
    notice_version    varchar NOT NULL,
    granted_at        timestamp NOT NULL DEFAULT now(),
    granted_ip        varchar,
    withdrawn_at      timestamp,
    withdrawn_reason  varchar
  )
  `,
  `CREATE INDEX IF NOT EXISTS biometric_consents_user_idx ON biometric_consents (user_id, granted_at)`,
  `
  CREATE TABLE IF NOT EXISTS facial_enrollments (
    id                        varchar PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                   varchar NOT NULL,
    product_scope             varchar NOT NULL DEFAULT 'pulsepay' CONSTRAINT facial_enrollments_product_scope_check CHECK (product_scope = 'pulsepay'),
    provider                  varchar NOT NULL,
    provider_subject_id       varchar NOT NULL,
    status                    varchar NOT NULL,
    consent_id                varchar NOT NULL,
    enrollment_job_ref        varchar,
    environment               varchar NOT NULL,
    enrolled_at               timestamp,
    revoked_at                timestamp,
    revoked_reason            varchar,
    provider_deletion_status  varchar NOT NULL DEFAULT 'NOT_REQUIRED',
    created_at                timestamp DEFAULT now(),
    updated_at                timestamp DEFAULT now()
  )
  `,
  `CREATE INDEX IF NOT EXISTS facial_enrollments_user_idx ON facial_enrollments (user_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS facial_enrollments_subject_idx ON facial_enrollments (provider, provider_subject_id)`,
  /*
   * At most one live enrollment per customer. PENDING counts as live so two concurrent "start
   * enrollment" requests cannot both create one — the second hits this index and is told to resume
   * the first. Database-enforced because an application check alone loses that race.
   */
  `
  CREATE UNIQUE INDEX IF NOT EXISTS facial_enrollments_one_live_per_user_idx
    ON facial_enrollments (user_id)
    WHERE status IN ('PENDING', 'ENROLLED')
  `,
  `
  CREATE TABLE IF NOT EXISTS facial_verification_sessions (
    id                varchar PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           varchar NOT NULL,
    enrollment_id     varchar NOT NULL,
    kind              varchar NOT NULL,
    purpose           varchar NOT NULL,
    provider          varchar NOT NULL,
    status            varchar NOT NULL,
    provider_job_ref  varchar,
    result_code       varchar,
    environment       varchar NOT NULL,
    capture_token_hash          varchar,
    capture_token_redeemed_at   timestamp,
    status_polls      integer NOT NULL DEFAULT 0,
    expires_at        timestamp NOT NULL,
    submitted_at      timestamp,
    decided_at        timestamp,
    last_polled_at    timestamp,
    created_at        timestamp DEFAULT now()
  )
  `,
  `ALTER TABLE facial_verification_sessions ADD COLUMN IF NOT EXISTS recovery_proof_consumed_at timestamp`,
  `ALTER TABLE facial_verification_sessions ADD COLUMN IF NOT EXISTS recovery_request_id varchar`,
  `
  CREATE TABLE IF NOT EXISTS identity_submission_snapshots (
    id               varchar PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          varchar NOT NULL,
    kind             varchar NOT NULL,
    account_number   varchar NOT NULL,
    attempt_at       timestamp NOT NULL,
    number_encrypted text NOT NULL,
    id_type          varchar,
    created_at       timestamp DEFAULT now()
  )
  `,
  `CREATE UNIQUE INDEX IF NOT EXISTS identity_snapshots_attempt_idx ON identity_submission_snapshots (user_id, kind, attempt_at)`,
  /*
   * When the vault went live in this database. Tier 1 verifications before it are backfilled
   * (LEGACY_BACKFILL) by an operator; the confirmation sweeper only replays ones after it, so it can
   * never relabel a pre-vault customer as a live 9PSB response.
   */
  `CREATE TABLE IF NOT EXISTS identity_vault_meta (key varchar PRIMARY KEY, value timestamp NOT NULL DEFAULT now())`,
  `INSERT INTO identity_vault_meta (key) VALUES ('installed_at') ON CONFLICT (key) DO NOTHING`,
  `CREATE INDEX IF NOT EXISTS facial_sessions_user_idx ON facial_verification_sessions (user_id, created_at)`,
  /*
   * A provider job can settle exactly one session. This is the replay defence: a job id that already
   * decided a session cannot be presented again to decide another.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS facial_sessions_job_idx ON facial_verification_sessions (provider, provider_job_ref)`,
  `CREATE INDEX IF NOT EXISTS facial_sessions_status_idx ON facial_verification_sessions (status, created_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS facial_sessions_capture_token_idx ON facial_verification_sessions (capture_token_hash)`,
  `
  CREATE TABLE IF NOT EXISTS identity_access_logs (
    id              varchar PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_type      varchar NOT NULL,
    actor_id        varchar NOT NULL,
    actor_email     varchar,
    action          varchar NOT NULL,
    target_user_id  varchar,
    reason          text,
    fields          jsonb,
    ip_address      varchar,
    created_at      timestamp DEFAULT now()
  )
  `,
  `CREATE INDEX IF NOT EXISTS identity_access_target_idx ON identity_access_logs (target_user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS identity_access_created_idx ON identity_access_logs (created_at)`,
  `
  CREATE TABLE IF NOT EXISTS identity_correction_requests (
    id               varchar PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          varchar NOT NULL,
    field            varchar NOT NULL,
    description      text NOT NULL,
    status           varchar NOT NULL DEFAULT 'OPEN',
    resolution_note  text,
    resolved_by      varchar,
    resolved_at      timestamp,
    created_at       timestamp DEFAULT now()
  )
  `,
  `CREATE INDEX IF NOT EXISTS identity_corrections_status_idx ON identity_correction_requests (status, created_at)`,
  /*
   * The access log is evidence. Ordinary application code may only append to it; the retention
   * purge is the one sanctioned delete and sets `identity.retention_purge` for its transaction.
   */
  `
  CREATE OR REPLACE FUNCTION identity_access_logs_append_only() RETURNS trigger AS $$
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      RAISE EXCEPTION 'identity_access_logs is append-only';
    END IF;
    IF coalesce(current_setting('identity.retention_purge', true), '') <> 'on' THEN
      RAISE EXCEPTION 'identity_access_logs rows may only be removed by the retention purge';
    END IF;
    RETURN OLD;
  END;
  $$ LANGUAGE plpgsql
  `,
  `
  DO $$
  BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger WHERE tgname = 'identity_access_logs_append_only_trg'
    ) THEN
      CREATE TRIGGER identity_access_logs_append_only_trg
        BEFORE UPDATE OR DELETE ON identity_access_logs
        FOR EACH ROW EXECUTE FUNCTION identity_access_logs_append_only();
    END IF;
  END
  $$
  `,
];

/** Arbitrary constant: serialises this migration across replicas booting at the same moment. */
const IDENTITY_MIGRATION_LOCK = 724_501_337;

export async function runIdentityVaultMigration(): Promise<void> {
  // One connection, one transaction, one advisory lock: two replicas booting together would
  // otherwise race on CREATE OR REPLACE FUNCTION and the trigger and log a spurious failure.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [IDENTITY_MIGRATION_LOCK]);
    for (const statement of IDENTITY_VAULT_DDL) {
      await client.query(statement);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  console.log("[Migration] Identity vault tables ready");
}
