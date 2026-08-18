-- ===========================================================================
-- PulsePay Payment Collection — 0003 — sessions, auth tokens, MFA
-- ===========================================================================
--
-- Adds what dashboard authentication needs: sessions, single-use tokens for
-- email verification and password reset, and TOTP recovery codes.
--
-- SECRET HANDLING: nothing here stores a credential in a form that is useful if
-- the database leaks. Session tokens, reset tokens and recovery codes are all
-- stored as SHA-256 hashes; the raw value exists only in the cookie or the email
-- that carried it. TOTP secrets live in `business_users.mfa_secret_enc`,
-- encrypted with AES-256-GCM.
--
-- WHY SESSIONS ARE NOT ENVIRONMENT-SCOPED: a person is the same person whether
-- they are looking at sandbox or production data. The environment is a per-request
-- view concern for dashboard users, and a property of the credential for API
-- callers — which is why `api_keys` carries `environment` and this does not.
-- ===========================================================================

SET LOCAL search_path = collect, public;

CREATE TYPE collect.auth_token_purpose AS ENUM (
  'email_verification',
  'password_reset',
  'mfa_reset'
);

-- ---------------------------------------------------------------------------
-- Additional columns on business_users
-- ---------------------------------------------------------------------------

ALTER TABLE collect.business_users
  -- Lets every session issued before a password change be invalidated, which is
  -- the whole point of changing a password after a suspected compromise.
  ADD COLUMN password_changed_at timestamptz,

  -- The last TOTP time-step this user successfully authenticated with.
  --
  -- Without it, a code observed over someone's shoulder or captured in transit
  -- is replayable for the remainder of its 30-second window, and with a skew
  -- allowance for longer. Recording the step makes each code single-use.
  ADD COLUMN mfa_last_step bigint;

COMMENT ON COLUMN collect.business_users.mfa_last_step IS
  'Last accepted TOTP time-step. A code at or below this step is refused, which '
  'makes every code single-use rather than valid for its whole window.';

-- ---------------------------------------------------------------------------
-- Sessions
-- ---------------------------------------------------------------------------

CREATE TABLE collect.business_sessions (
  id                  bigserial PRIMARY KEY,
  public_id           text NOT NULL UNIQUE,
  business_id         bigint NOT NULL REFERENCES collect.businesses(id) ON DELETE CASCADE,
  business_user_id    bigint NOT NULL
                        REFERENCES collect.business_users(id) ON DELETE CASCADE,
  -- SHA-256 of the session token. The raw token exists only in the cookie.
  token_hash          text NOT NULL,
  -- False until the second factor has been satisfied. A session in this state is
  -- permitted to call the MFA endpoints and nothing else, so a correct password
  -- alone never grants access to merchant data.
  mfa_satisfied       boolean NOT NULL DEFAULT false,
  ip                  inet,
  user_agent          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  last_seen_at        timestamptz NOT NULL DEFAULT now(),
  -- Idle expiry, extended as the session is used.
  expires_at          timestamptz NOT NULL,
  -- Hard ceiling that renewal cannot move. Without it an active session lives
  -- forever, and a stolen token with it.
  absolute_expires_at timestamptz NOT NULL,
  revoked_at          timestamptz,
  revoked_reason      text,
  CONSTRAINT session_expiry_within_absolute CHECK (expires_at <= absolute_expires_at)
);

CREATE UNIQUE INDEX business_sessions_token_key ON collect.business_sessions (token_hash);
-- The authentication hot path: only live sessions are scanned.
CREATE INDEX business_sessions_live_idx
  ON collect.business_sessions (token_hash) WHERE revoked_at IS NULL;
CREATE INDEX business_sessions_user_idx
  ON collect.business_sessions (business_user_id, created_at DESC);
CREATE INDEX business_sessions_expiry_idx ON collect.business_sessions (expires_at);

-- ---------------------------------------------------------------------------
-- Single-use tokens
-- ---------------------------------------------------------------------------

CREATE TABLE collect.auth_tokens (
  id               bigserial PRIMARY KEY,
  business_id      bigint NOT NULL REFERENCES collect.businesses(id) ON DELETE CASCADE,
  business_user_id bigint NOT NULL
                     REFERENCES collect.business_users(id) ON DELETE CASCADE,
  purpose          collect.auth_token_purpose NOT NULL,
  -- Hash only. The raw token exists solely in the email that carried it.
  token_hash       text NOT NULL,
  expires_at       timestamptz NOT NULL,
  used_at          timestamptz,
  -- Recorded so a reset arriving from an unexpected address is investigable.
  requested_ip     inet,
  requested_user_agent text,
  consumed_ip      inet,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX auth_tokens_token_key ON collect.auth_tokens (token_hash);
CREATE INDEX auth_tokens_user_purpose_idx
  ON collect.auth_tokens (business_user_id, purpose, created_at DESC);
-- Only one live token per user per purpose, so requesting a second reset
-- invalidates the first rather than leaving two valid links in two inboxes.
CREATE UNIQUE INDEX auth_tokens_one_live_per_purpose
  ON collect.auth_tokens (business_user_id, purpose)
  WHERE used_at IS NULL;

-- ---------------------------------------------------------------------------
-- MFA recovery codes
-- ---------------------------------------------------------------------------

-- MFA is mandatory for owner and finance roles, so recovery codes are not
-- optional: without them, a lost phone means a support ticket and manual
-- database intervention to restore access to a merchant's own money.
CREATE TABLE collect.mfa_recovery_codes (
  id               bigserial PRIMARY KEY,
  business_id      bigint NOT NULL REFERENCES collect.businesses(id) ON DELETE CASCADE,
  business_user_id bigint NOT NULL
                     REFERENCES collect.business_users(id) ON DELETE CASCADE,
  -- Hash only, and single-use.
  code_hash        text NOT NULL,
  used_at          timestamptz,
  used_ip          inet,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_user_id, code_hash)
);

CREATE INDEX mfa_recovery_codes_unused_idx
  ON collect.mfa_recovery_codes (business_user_id) WHERE used_at IS NULL;

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  tenant_tables text[] := ARRAY[
    'business_sessions', 'auth_tokens', 'mfa_recovery_codes'
  ];
  t text;
BEGIN
  FOREACH t IN ARRAY tenant_tables
  LOOP
    EXECUTE format('ALTER TABLE collect.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE collect.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON collect.%I
         FOR ALL TO collect_app
         USING      (business_id = collect.current_business_id())
         WITH CHECK (business_id = collect.current_business_id())', t);
    EXECUTE format(
      'CREATE POLICY service_access ON collect.%I
         FOR ALL TO collect_service USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

-- New tables inherited the schema-wide grants via ALTER DEFAULT PRIVILEGES in
-- 0002, so no explicit GRANT is needed here. Asserted below rather than assumed.

-- ---------------------------------------------------------------------------
-- Reusable coverage guard
-- ---------------------------------------------------------------------------

-- Promoted from the inline block at the end of 0002 into a function.
--
-- Migration 0002 checked coverage once, for the tables that existed then. Every
-- migration after it needs the same check, and copying twenty lines of
-- security-critical SQL into each one is how they drift. Future migrations that
-- add a table must call this as their final statement.
CREATE OR REPLACE FUNCTION collect.assert_rls_coverage()
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  unprotected text[];
  unpolicied  text[];
BEGIN
  -- `schema_migrations` is the single documented exception: it holds no
  -- application data, both app roles have had every privilege revoked, and it
  -- cannot be FORCEd without locking out the migration runner that owns it.
  SELECT array_agg(c.relname ORDER BY c.relname) INTO unprotected
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'collect'
    AND c.relkind = 'r'
    AND c.relname <> 'schema_migrations'
    AND (c.relrowsecurity = false OR c.relforcerowsecurity = false);

  IF unprotected IS NOT NULL THEN
    RAISE EXCEPTION
      'Row-level security is not enabled and forced on: %. '
      'Every table in the collect schema must be covered before this migration '
      'can complete.',
      array_to_string(unprotected, ', ')
      USING ERRCODE = 'check_violation';
  END IF;

  -- Enabling RLS without any policy is not a safe default either: it silently
  -- makes a table unreadable by the service role, which shows up much later as
  -- a background worker that quietly processes nothing.
  SELECT array_agg(c.relname ORDER BY c.relname) INTO unpolicied
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'collect'
    AND c.relkind = 'r'
    AND c.relname <> 'schema_migrations'
    AND NOT EXISTS (
      SELECT 1 FROM pg_policies p
       WHERE p.schemaname = 'collect'
         AND p.tablename = c.relname
         AND p.policyname = 'service_access'
    );

  IF unpolicied IS NOT NULL THEN
    RAISE EXCEPTION
      'These tables have row-level security but no service_access policy: %. '
      'Background work would silently see zero rows.',
      array_to_string(unpolicied, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

COMMENT ON FUNCTION collect.assert_rls_coverage() IS
  'Fails if any table in the collect schema lacks forced row-level security or a '
  'service_access policy. Call as the final statement of every migration that '
  'adds a table.';

SELECT collect.assert_rls_coverage();

-- Verify the inherited grants actually landed, rather than trusting that
-- ALTER DEFAULT PRIVILEGES in 0002 applied to tables created here.
DO $$
DECLARE
  missing text[];
BEGIN
  SELECT array_agg(t.table_name ORDER BY t.table_name) INTO missing
  FROM (VALUES ('business_sessions'), ('auth_tokens'), ('mfa_recovery_codes'))
         AS t(table_name)
  WHERE NOT has_table_privilege('collect_app', 'collect.' || t.table_name, 'SELECT');

  IF missing IS NOT NULL THEN
    RAISE EXCEPTION
      'collect_app cannot read: %. Default privileges did not apply to these tables.',
      array_to_string(missing, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;
