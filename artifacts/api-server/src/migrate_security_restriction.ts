import { pool } from "./db.js";

/*
 * Duress PIN and Emergency Account Lock (src/security/). Every statement is idempotent.
 *
 *   users                          the live restriction (what every money-out check reads)
 *   security_incidents             one row per activation: who, how, from where, and how it ended
 *   security_incident_events       append-only trail of every activation, attempt, approval, refusal
 *   security_recovery_requests     self-service and support-assisted recoveries and their proofs
 */
export function securityRestrictionCommands(): string[] {
  return [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS security_restriction text;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS security_restricted_at timestamp;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS duress_pin_hash text;`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS duress_pin_set_at timestamp;`,
    `DO $$ BEGIN
       ALTER TABLE users ADD CONSTRAINT users_security_restriction_valid
         CHECK (security_restriction IS NULL OR security_restriction IN ('DURESS', 'EMERGENCY_LOCK'));
     EXCEPTION WHEN duplicate_object THEN NULL; END $$;`,
    `CREATE TABLE IF NOT EXISTS security_incidents (
       id serial PRIMARY KEY,
       user_id text NOT NULL,
       kind text NOT NULL CHECK (kind IN ('DURESS', 'EMERGENCY_LOCK')),
       status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RECOVERED')),
       activated_via text NOT NULL,
       activated_ip text,
       activated_device_id text,
       activated_user_agent text,
       cards_frozen integer NOT NULL DEFAULT 0,
       cards_freeze_unconfirmed integer NOT NULL DEFAULT 0,
       sessions_revoked boolean NOT NULL DEFAULT false,
       activated_at timestamp NOT NULL DEFAULT now(),
       recovered_at timestamp,
       recovery_request_id uuid
     );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS security_incidents_one_active_per_kind
       ON security_incidents (user_id, kind) WHERE status = 'ACTIVE';`,
    `CREATE INDEX IF NOT EXISTS security_incidents_status_idx ON security_incidents (status, activated_at DESC);`,
    `CREATE TABLE IF NOT EXISTS security_incident_events (
       id bigserial PRIMARY KEY,
       user_id text NOT NULL,
       incident_id integer,
       recovery_request_id uuid,
       event text NOT NULL,
       actor_type text NOT NULL CHECK (actor_type IN ('CUSTOMER', 'STAFF', 'SYSTEM')),
       actor_id text,
       actor_name text,
       ip text,
       details jsonb,
       created_at timestamp NOT NULL DEFAULT now()
     );`,
    `CREATE INDEX IF NOT EXISTS security_incident_events_user_idx ON security_incident_events (user_id, created_at DESC);`,
    `CREATE OR REPLACE FUNCTION security_incident_events_append_only() RETURNS trigger AS $$
     BEGIN RAISE EXCEPTION 'security_incident_events is append-only'; END; $$ LANGUAGE plpgsql;`,
    `DROP TRIGGER IF EXISTS security_incident_events_no_change ON security_incident_events;`,
    `CREATE TRIGGER security_incident_events_no_change BEFORE UPDATE OR DELETE ON security_incident_events
       FOR EACH ROW EXECUTE FUNCTION security_incident_events_append_only();`,
    `CREATE TABLE IF NOT EXISTS security_recovery_requests (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       user_id text NOT NULL,
       method text NOT NULL CHECK (method IN ('SELF_SERVICE', 'SUPPORT_ASSISTED')),
       status text NOT NULL DEFAULT 'OPEN'
         CHECK (status IN ('OPEN', 'AWAITING_SECOND_APPROVAL', 'COMPLETED', 'REJECTED', 'CANCELLED', 'EXPIRED')),
       email_verified_at timestamp,
       password_verified_at timestamp,
       face_verified_at timestamp,
       face_method text,
       override_procedure text,
       override_evidence text,
       override_by text,
       override_at timestamp,
       opened_by_staff text,
       opened_reason text,
       first_approver text,
       first_approved_at timestamp,
       first_approver_note text,
       second_approver text,
       second_approved_at timestamp,
       rejected_by text,
       rejected_reason text,
       created_at timestamp NOT NULL DEFAULT now(),
       expires_at timestamp NOT NULL,
       completed_at timestamp
     );`,
    `ALTER TABLE security_recovery_requests ADD COLUMN IF NOT EXISTS password_failures integer NOT NULL DEFAULT 0;`,
    // The provider liveness session opened for this request (bytID). Held server-side so the
    // customer's app can never substitute a session of its own when the result is read.
    `ALTER TABLE security_recovery_requests ADD COLUMN IF NOT EXISTS liveness_provider text;`,
    `ALTER TABLE security_recovery_requests ADD COLUMN IF NOT EXISTS liveness_session_id text;`,
    // ── Identity verification challenges (src/identity/verification.ts) ─────────────────────
    // One row per time PulsePay decides it needs to see the customer's face: a live selfie matched
    // to the photo on their own BVN/NIN record. A PASSED row authorises exactly one action (its
    // purpose) once, within minutes, and is then CONSUMED — so a result cannot be replayed.
    `CREATE TABLE IF NOT EXISTS identity_challenges (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       user_id text NOT NULL,
       reason text NOT NULL,
       purpose text NOT NULL,
       status text NOT NULL DEFAULT 'PENDING'
         CHECK (status IN ('PENDING', 'PASSED', 'FAILED', 'EXPIRED', 'CONSUMED', 'CANCELLED')),
       provider text,
       provider_session_id text,
       attempts integer NOT NULL DEFAULT 0,
       max_attempts integer NOT NULL DEFAULT 3,
       last_failure text,
       face_score integer,
       registry text,
       context jsonb,
       session_id text,
       created_at timestamp NOT NULL DEFAULT now(),
       expires_at timestamp NOT NULL,
       passed_at timestamp,
       consumed_at timestamp
     );`,
    `CREATE INDEX IF NOT EXISTS identity_challenges_user_idx ON identity_challenges (user_id, created_at DESC);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS identity_challenges_provider_session_once
       ON identity_challenges (provider_session_id) WHERE provider_session_id IS NOT NULL;`,
    // Why a reduced limit applies (the cap itself is users.reactivation_limit_until).
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS restricted_limit_reason text;`,
    `CREATE UNIQUE INDEX IF NOT EXISTS security_recovery_one_open_per_user
       ON security_recovery_requests (user_id) WHERE status IN ('OPEN', 'AWAITING_SECOND_APPROVAL');`,
  ];
}

export async function runSecurityRestrictionMigration(): Promise<void> {
  for (const q of securityRestrictionCommands()) await pool.query(q);
}
