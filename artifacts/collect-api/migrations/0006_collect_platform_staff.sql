-- ---------------------------------------------------------------------------
-- 0006 — Platform staff: identity, sessions, RBAC, a read-only role, and an
--        audit trail the application can no longer rewrite.
--
-- WHY THIS MIGRATION EXISTS
--
-- The Payment Collection backend had exactly two actors, business_user and
-- api_key, and BOTH carry a required non-nullable business_id. There was no way
-- to represent a person who belongs to no merchant, which is precisely what a
-- member of PulsePay staff is. The only pre-existing trace of the idea was the
-- unused `platform_staff` member of the actor_type audit enum.
--
-- That absence was load-bearing: it meant the admin console could not be built
-- on merchant authentication with an "is admin" flag, because there was no
-- merchant-shaped hole to put a non-merchant into.
--
-- THREE THINGS HAPPEN HERE, AND THEY ARE SEPARABLE CONCERNS
--
--   1. Staff identity, sessions and a role/permission matrix — a vocabulary
--      deliberately SEPARATE from collect.role_permissions, because
--      loadRoleMatrix() throws on any role that is not a known business_role,
--      so putting a staff role in that table would break every merchant
--      request in the system.
--
--   2. A third database role, collect_platform, that can SELECT and nothing
--      else, with secret columns revoked at the COLUMN level. The admin console
--      is inherently cross-tenant, so it cannot use collect_app; but
--      collect_service is full read AND WRITE over every merchant with row-level
--      security providing no backstop at all, which is far more authority than
--      an investigation screen needs.
--
--   3. audit_logs and api_logs become immutable to the application. Before this
--      migration the blanket grant in 0002 gave collect_app and collect_service
--      UPDATE and DELETE on the audit trail, so application code could rewrite
--      its own history. That is now revoked.
--
-- Amounts, currencies and money are untouched: this migration adds no financial
-- column and alters no financial rule.
-- ---------------------------------------------------------------------------

SET LOCAL search_path = collect, public;

-- ---------------------------------------------------------------------------
-- 1. Staff roles
-- ---------------------------------------------------------------------------

-- Six roles, each a job rather than a privilege level. `support` is deliberately
-- read-only everywhere and holds no fee, currency or capability access at all:
-- an investigation role investigates, and the requirement is explicit that
-- support must not receive unrestricted financial privileges.
CREATE TYPE collect.platform_staff_role AS ENUM (
  'super_admin',
  'operations',
  'support',
  'finance',
  'technical',
  'compliance'
);

-- ---------------------------------------------------------------------------
-- 2. Staff identity
--
-- Mirrors collect.business_users closely on purpose, so src/auth/password.ts —
-- its bcrypt(base64(sha256(pw))) scheme, its policy checks and its lockout
-- counters — is reused rather than reimplemented. A second password
-- implementation in the same codebase is a second thing to get wrong.
--
-- There is NO business_id and NO environment column. Staff belong to no
-- merchant, and a staff row carrying an "impersonated" business id would let
-- every existing tenant-scoped query silently accept staff.
-- ---------------------------------------------------------------------------

CREATE TABLE collect.platform_staff (
  id                 bigserial PRIMARY KEY,
  public_id          text NOT NULL UNIQUE,
  email              text NOT NULL,
  full_name          text NOT NULL,
  password_hash      text,
  role               collect.platform_staff_role NOT NULL,
  status             collect.member_status NOT NULL DEFAULT 'invited',

  -- Second factor. MFA is MANDATORY for every staff role — see the enrolment
  -- note in section 4 — so these are not optional in practice, only in schema,
  -- because a staff member must exist before they can enrol.
  mfa_secret_enc     bytea,
  mfa_enrolled_at    timestamptz,
  -- The last accepted TOTP step, so a code cannot be spent twice.
  mfa_last_step      bigint,

  -- Lockout state, same policy as merchant users (5 failures, 15 minutes).
  failed_login_count integer NOT NULL DEFAULT 0,
  locked_until       timestamptz,
  last_login_at      timestamptz,
  password_changed_at timestamptz,

  -- Who created this account. text rather than a FK because the first
  -- super_admin is necessarily created by a provisioning script, not by a peer.
  created_by         text,
  disabled_at        timestamptz,
  disabled_reason    text,

  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT platform_staff_disabled_has_reason
    CHECK (disabled_at IS NULL OR disabled_reason IS NOT NULL)
);

-- Case-insensitive uniqueness, matching the merchant convention: an address
-- differing only in case is the same person, and two rows would make "which
-- password is current" ambiguous.
CREATE UNIQUE INDEX platform_staff_email_idx ON collect.platform_staff (lower(email));
CREATE INDEX platform_staff_role_idx ON collect.platform_staff (role, status);

COMMENT ON TABLE collect.platform_staff IS
  'PulsePay staff who operate the Payment Collection platform. Not merchant users: '
  'these rows have no business_id and are authorised by platform_staff_role_permissions.';

-- ---------------------------------------------------------------------------
-- 3. Staff sessions
--
-- Mirrors collect.business_sessions: only a SHA-256 hash of the token is
-- stored, and there are two independent expiry clocks. The idle clock renews on
-- use; the absolute clock never does, so a continuously active session still
-- ends. The CHECK makes the relationship structural rather than a convention
-- the renewal code has to remember.
--
-- Staff sessions are SHORTER than merchant sessions (deliberately: 30 minutes
-- idle, 8 hours absolute, versus 2 hours and 12) because this session can
-- suspend a merchant.
-- ---------------------------------------------------------------------------

CREATE TABLE collect.platform_staff_sessions (
  id                  bigserial PRIMARY KEY,
  public_id           text NOT NULL UNIQUE,
  platform_staff_id   bigint NOT NULL REFERENCES collect.platform_staff(id) ON DELETE CASCADE,
  token_hash          text NOT NULL UNIQUE,
  mfa_satisfied       boolean NOT NULL DEFAULT false,
  ip                  inet,
  user_agent          text,
  last_seen_at        timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at          timestamptz,
  revoked_reason      text,
  created_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT platform_staff_sessions_idle_within_absolute
    CHECK (expires_at <= absolute_expires_at)
);

CREATE INDEX platform_staff_sessions_staff_idx
  ON collect.platform_staff_sessions (platform_staff_id, created_at DESC);
-- Drives session cleanup and the "active sessions" view.
CREATE INDEX platform_staff_sessions_live_idx
  ON collect.platform_staff_sessions (expires_at)
  WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- 4. The permission matrix, as data
--
-- Separate table from collect.role_permissions, for the reason in the header:
-- that table's loader refuses unknown roles. Keeping the matrix in the database
-- rather than in TypeScript means a permission question has one answer, and the
-- answer is auditable by query rather than by reading code.
--
-- Permissions are namespaced `admin:` so that a staff permission can never be
-- confused with — or accidentally satisfy — a merchant permission. The two
-- vocabularies do not intersect, and a test asserts it.
-- ---------------------------------------------------------------------------

CREATE TABLE collect.platform_staff_role_permissions (
  role       collect.platform_staff_role NOT NULL,
  permission text NOT NULL,
  PRIMARY KEY (role, permission)
);

COMMENT ON TABLE collect.platform_staff_role_permissions IS
  'Which admin permissions each staff role holds. Separate from role_permissions '
  'because that table is keyed on business_role and its loader rejects unknown roles.';

-- super_admin: everything, including staff management.
INSERT INTO collect.platform_staff_role_permissions (role, permission) VALUES
  ('super_admin', 'admin:dashboard:read'),
  ('super_admin', 'admin:merchants:read'),
  ('super_admin', 'admin:merchants:write'),
  ('super_admin', 'admin:merchants:verify'),
  ('super_admin', 'admin:transactions:read'),
  ('super_admin', 'admin:payments:read'),
  ('super_admin', 'admin:customers:read'),
  ('super_admin', 'admin:settlements:read'),
  ('super_admin', 'admin:reconciliation:read'),
  ('super_admin', 'admin:reconciliation:write'),
  ('super_admin', 'admin:fees:read'),
  ('super_admin', 'admin:fees:write'),
  ('super_admin', 'admin:webhooks:read'),
  ('super_admin', 'admin:webhooks:retry'),
  ('super_admin', 'admin:provider:read'),
  ('super_admin', 'admin:api:read'),
  ('super_admin', 'admin:config:read'),
  ('super_admin', 'admin:config:write'),
  ('super_admin', 'admin:compliance:read'),
  ('super_admin', 'admin:audit:read'),
  ('super_admin', 'admin:staff:read'),
  ('super_admin', 'admin:staff:write');

-- operations: run the platform day to day. Merchant lifecycle, payment
-- investigation, reconciliation resolution, webhook retry. No fee or currency
-- configuration (finance owns money rules) and no staff management.
INSERT INTO collect.platform_staff_role_permissions (role, permission) VALUES
  ('operations', 'admin:dashboard:read'),
  ('operations', 'admin:merchants:read'),
  ('operations', 'admin:merchants:write'),
  ('operations', 'admin:transactions:read'),
  ('operations', 'admin:payments:read'),
  ('operations', 'admin:customers:read'),
  ('operations', 'admin:settlements:read'),
  ('operations', 'admin:reconciliation:read'),
  ('operations', 'admin:reconciliation:write'),
  ('operations', 'admin:webhooks:read'),
  ('operations', 'admin:webhooks:retry'),
  ('operations', 'admin:provider:read'),
  ('operations', 'admin:audit:read');

-- support: look-up and investigation ONLY. Zero write permissions, and no fee,
-- settlement, currency or capability access. A support agent needs to answer
-- "what happened to this payment", which is a read.
INSERT INTO collect.platform_staff_role_permissions (role, permission) VALUES
  ('support', 'admin:dashboard:read'),
  ('support', 'admin:merchants:read'),
  ('support', 'admin:transactions:read'),
  ('support', 'admin:payments:read'),
  ('support', 'admin:customers:read');

-- finance: money rules and money movement reporting.
INSERT INTO collect.platform_staff_role_permissions (role, permission) VALUES
  ('finance', 'admin:dashboard:read'),
  ('finance', 'admin:merchants:read'),
  ('finance', 'admin:transactions:read'),
  ('finance', 'admin:payments:read'),
  ('finance', 'admin:settlements:read'),
  ('finance', 'admin:reconciliation:read'),
  ('finance', 'admin:reconciliation:write'),
  ('finance', 'admin:fees:read'),
  ('finance', 'admin:fees:write'),
  ('finance', 'admin:audit:read');

-- technical: the integration surface. Webhooks, provider health, API activity.
-- Reads transactions because a provider error is diagnosed against one.
INSERT INTO collect.platform_staff_role_permissions (role, permission) VALUES
  ('technical', 'admin:dashboard:read'),
  ('technical', 'admin:transactions:read'),
  ('technical', 'admin:payments:read'),
  ('technical', 'admin:webhooks:read'),
  ('technical', 'admin:webhooks:retry'),
  ('technical', 'admin:provider:read'),
  ('technical', 'admin:api:read'),
  ('technical', 'admin:config:read'),
  ('technical', 'admin:audit:read');

-- compliance: verification, risk and the audit trail.
INSERT INTO collect.platform_staff_role_permissions (role, permission) VALUES
  ('compliance', 'admin:dashboard:read'),
  ('compliance', 'admin:merchants:read'),
  ('compliance', 'admin:merchants:verify'),
  ('compliance', 'admin:transactions:read'),
  ('compliance', 'admin:payments:read'),
  ('compliance', 'admin:customers:read'),
  ('compliance', 'admin:compliance:read'),
  ('compliance', 'admin:audit:read');

-- ---------------------------------------------------------------------------
-- 5. updated_at maintenance
-- ---------------------------------------------------------------------------

CREATE TRIGGER platform_staff_touch_updated_at
  BEFORE UPDATE ON collect.platform_staff
  FOR EACH ROW EXECUTE FUNCTION collect.touch_updated_at();

-- ---------------------------------------------------------------------------
-- 6. The read-only platform role
--
-- collect_platform can SELECT and do nothing else. Not a convention — a
-- privilege. An admin read handler with a bug cannot write, and a stolen admin
-- session cannot mutate anything through a read path, because the connection
-- that serves reads holds no write privilege to abuse.
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'collect_platform') THEN
    CREATE ROLE collect_platform NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA collect TO collect_platform;
GRANT SELECT ON ALL TABLES IN SCHEMA collect TO collect_platform;
-- Sequences: USAGE is deliberately NOT granted. A read-only role has no reason
-- to advance a sequence, and SELECT alone lets it read currval for diagnostics.
GRANT SELECT ON ALL SEQUENCES IN SCHEMA collect TO collect_platform;
ALTER DEFAULT PRIVILEGES IN SCHEMA collect
  GRANT SELECT ON TABLES TO collect_platform;
REVOKE CREATE ON SCHEMA collect FROM collect_platform;
-- The bookkeeping table follows the same rule as the other two roles.
REVOKE ALL ON collect.schema_migrations FROM collect_platform;

-- ---------------------------------------------------------------------------
-- 7. Secrets are unreadable by the read-only role, at the COLUMN level
--
-- The requirement is that the admin panel must never display API secrets,
-- encryption keys, private credentials or webhook signing secrets. The weakest
-- form of that promise is "no handler selects them". The strongest available
-- form is that the role serving admin reads CANNOT select them, so no future
-- handler can leak one by accident. That is what this section does.
--
-- Mechanism note: in PostgreSQL a table-level SELECT grant DOMINATES column
-- privileges, so `REVOKE SELECT (col)` while table-level SELECT remains has no
-- effect. The table grant must be revoked first and column grants issued in its
-- place. Doing that by hand would rot the moment a column is added, so the
-- complement is computed from the catalogue: name the columns to DENY, and every
-- other column — including ones added later by a future migration — is granted.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  denied   record;
  col_list text;
BEGIN
  FOR denied IN
    SELECT * FROM (VALUES
      -- Merchant user credentials.
      ('business_users',    ARRAY['password_hash', 'mfa_secret_enc', 'mfa_last_step']),
      -- The hash an API key is looked up by. Reading it enables offline attack.
      ('api_keys',          ARRAY['secret_hash']),
      -- Outbound webhook signing secrets, encrypted at rest. last4 stays readable.
      ('webhook_endpoints', ARRAY['signing_secret_enc']),
      -- Director identity numbers. last4 and verified_at stay readable, which is
      -- all a compliance reviewer needs to see.
      ('business_directors', ARRAY['bvn_enc', 'nin_enc']),
      -- Staff credentials: an admin read path must not be able to read another
      -- staff member's password hash or second-factor seed.
      ('platform_staff',    ARRAY['password_hash', 'mfa_secret_enc', 'mfa_last_step'])
    ) AS t(table_name, denied_columns)
  LOOP
    EXECUTE format('REVOKE SELECT ON collect.%I FROM collect_platform', denied.table_name);

    SELECT string_agg(format('%I', c.column_name), ', ' ORDER BY c.ordinal_position)
      INTO col_list
    FROM information_schema.columns c
    WHERE c.table_schema = 'collect'
      AND c.table_name = denied.table_name
      AND NOT (c.column_name = ANY (denied.denied_columns));

    IF col_list IS NULL THEN
      RAISE EXCEPTION 'No readable columns computed for collect.%', denied.table_name;
    END IF;

    EXECUTE format('GRANT SELECT (%s) ON collect.%I TO collect_platform',
                   col_list, denied.table_name);
  END LOOP;
END $$;

-- Tables the read-only role may not touch at all.
--
-- These hold nothing but credential material and session tokens. There is no
-- admin screen that needs a row from them: "who is logged in" is answered from
-- platform_staff plus session metadata, and session metadata is not worth the
-- risk of exposing the token hash column alongside it.
REVOKE ALL ON
  collect.business_sessions,
  collect.auth_tokens,
  collect.mfa_recovery_codes,
  collect.platform_staff_sessions,
  collect.business_invites
FROM collect_platform;

-- ---------------------------------------------------------------------------
-- 8. Row-level security for the three new tables
--
-- Platform-owned, so they follow the platform_tables pattern from 0002: RLS
-- enabled and forced, a service_access policy, and every privilege revoked from
-- the tenant role. A merchant request must not be able to read staff rows even
-- if a handler asks — and a privilege error names the table, where a policy that
-- returns zero rows reads like "there are no staff", which gets debugged in the
-- wrong place.
-- ---------------------------------------------------------------------------

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'platform_staff', 'platform_staff_sessions', 'platform_staff_role_permissions'
  ]
  LOOP
    EXECUTE format('ALTER TABLE collect.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE collect.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY service_access ON collect.%I
         FOR ALL TO collect_service USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON collect.%I FROM collect_app', t);
  END LOOP;
END $$;

-- The staff role matrix is readable by the read-only role: resolving a staff
-- member's permissions is a read the admin API performs on every request.
GRANT SELECT ON collect.platform_staff_role_permissions TO collect_platform;

-- ---------------------------------------------------------------------------
-- 9. A read policy for collect_platform on every table
--
-- FOR SELECT only, USING (true): the admin console is intentionally
-- cross-tenant, and that authority is written down in the catalogue where it can
-- be reviewed, rather than being an implicit consequence of using a role that
-- happens not to be scoped.
--
-- Applied by a loop over the catalogue rather than a hand-written list, so a
-- table added by a later migration is covered when that migration re-runs this
-- pattern — and, more importantly, so nothing was skipped today.
-- ---------------------------------------------------------------------------

DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'collect'
      AND c.relkind = 'r'
      AND c.relname <> 'schema_migrations'
    ORDER BY c.relname
  LOOP
    EXECUTE format(
      'CREATE POLICY platform_read ON collect.%I
         FOR SELECT TO collect_platform USING (true)', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 10. The audit trail becomes immutable to the application
--
-- Before this migration the blanket grant in 0002 gave collect_app and
-- collect_service UPDATE and DELETE on collect.audit_logs. Application code
-- could rewrite its own history, which makes the audit trail evidence of
-- nothing.
--
-- WHY PRIVILEGES AND NOT THE EXISTING collect.forbid_mutation() TRIGGER —
-- this is the interesting part, and it is a real interaction rather than a
-- preference.
--
--   audit_logs.business_id is REFERENCES collect.businesses(id) ON DELETE SET
--   NULL. A BEFORE UPDATE trigger fires on ANY update, including the one
--   PostgreSQL performs itself to satisfy that referential action. So attaching
--   forbid_mutation here would make deleting a business impossible, and the
--   error would blame the audit table — a confusing failure a long way from its
--   cause.
--
--   Referential actions execute with the privileges of the referencing table's
--   owner, not the current role. So REVOKE blocks every application write path
--   while leaving the ON DELETE SET NULL working exactly as designed.
--
-- api_logs gets the same treatment: it is insert-only by construction.
--
-- compliance_events deliberately does NOT. It has a resolution workflow —
-- resolved_at, resolved_by, resolution_note — that has to be able to write.
-- ---------------------------------------------------------------------------

REVOKE UPDATE, DELETE ON collect.audit_logs  FROM collect_app, collect_service, collect_platform;
REVOKE UPDATE, DELETE ON collect.api_logs    FROM collect_app, collect_service, collect_platform;

COMMENT ON TABLE collect.audit_logs IS
  'Append-only from the application''s point of view: UPDATE and DELETE are revoked '
  'from every application role. Enforced by privilege rather than by trigger because '
  'business_id is ON DELETE SET NULL and a BEFORE UPDATE trigger would block that '
  'referential action.';

-- ---------------------------------------------------------------------------
-- 11. Assertions
--
-- Every migration that adds a table ends by proving the invariants still hold,
-- rather than trusting that the loops above did what they read as doing.
-- ---------------------------------------------------------------------------

SELECT collect.assert_rls_coverage();

-- 11a. Every table must now carry a platform_read policy. If section 9 skipped
-- one, the admin console would see zero rows from it and the symptom would look
-- like missing data rather than a missing policy.
DO $$
DECLARE missing text[];
BEGIN
  SELECT array_agg(c.relname ORDER BY c.relname) INTO missing
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'collect'
    AND c.relkind = 'r'
    AND c.relname <> 'schema_migrations'
    AND NOT EXISTS (
      SELECT 1 FROM pg_policies p
       WHERE p.schemaname = 'collect'
         AND p.tablename = c.relname
         AND p.policyname = 'platform_read'
    );

  IF missing IS NOT NULL THEN
    RAISE EXCEPTION
      'These tables have no platform_read policy: %. The admin console would read '
      'zero rows from them.', array_to_string(missing, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- 11b. The read-only role must hold no write privilege anywhere. This is the
-- assertion that makes section 6 a guarantee instead of an intention: if any
-- future grant hands collect_platform a write, this fails.
DO $$
DECLARE offending text[];
BEGIN
  SELECT array_agg(DISTINCT format('%s:%s', table_name, privilege_type)
                   ORDER BY format('%s:%s', table_name, privilege_type))
    INTO offending
  FROM information_schema.table_privileges
  WHERE table_schema = 'collect'
    AND grantee = 'collect_platform'
    AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER');

  IF offending IS NOT NULL THEN
    RAISE EXCEPTION
      'collect_platform holds write privileges it must never have: %.',
      array_to_string(offending, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- 11c. Secret columns must be unreadable by the read-only role. Stated as an
-- assertion because the column-grant mechanism in section 7 is subtle enough
-- that "it looked right" is not sufficient evidence.
DO $$
DECLARE leaked text[];
BEGIN
  SELECT array_agg(format('%s.%s', table_name, column_name)
                   ORDER BY format('%s.%s', table_name, column_name))
    INTO leaked
  FROM information_schema.column_privileges
  WHERE table_schema = 'collect'
    AND grantee = 'collect_platform'
    AND privilege_type = 'SELECT'
    AND (
      (table_name = 'business_users'     AND column_name IN ('password_hash', 'mfa_secret_enc')) OR
      (table_name = 'api_keys'           AND column_name = 'secret_hash') OR
      (table_name = 'webhook_endpoints'  AND column_name = 'signing_secret_enc') OR
      (table_name = 'business_directors' AND column_name IN ('bvn_enc', 'nin_enc')) OR
      (table_name = 'platform_staff'     AND column_name IN ('password_hash', 'mfa_secret_enc'))
    );

  IF leaked IS NOT NULL THEN
    RAISE EXCEPTION
      'collect_platform can read secret columns: %. The admin read path must not be '
      'able to select credential material.', array_to_string(leaked, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- 11d. Non-secret columns on those same tables must STILL be readable. A
-- revoke-then-grant that revoked and failed to grant would leave the admin
-- console unable to list merchant users at all, and 11c would happily pass.
DO $$
DECLARE unreadable text[];
BEGIN
  SELECT array_agg(format('%s.%s', t.table_name, t.column_name)
                   ORDER BY format('%s.%s', t.table_name, t.column_name))
    INTO unreadable
  FROM (VALUES
    ('business_users', 'email'), ('business_users', 'role'), ('business_users', 'status'),
    ('api_keys', 'last4'), ('api_keys', 'scopes'), ('api_keys', 'revoked_at'),
    ('webhook_endpoints', 'url'), ('webhook_endpoints', 'secret_last4'),
    ('business_directors', 'bvn_last4'), ('business_directors', 'first_name'),
    ('platform_staff', 'email'), ('platform_staff', 'role'), ('platform_staff', 'status')
  ) AS t(table_name, column_name)
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.column_privileges p
     WHERE p.table_schema = 'collect'
       AND p.grantee = 'collect_platform'
       AND p.privilege_type = 'SELECT'
       AND p.table_name = t.table_name
       AND p.column_name = t.column_name
  );

  IF unreadable IS NOT NULL THEN
    RAISE EXCEPTION
      'collect_platform cannot read these non-secret columns: %. The column grant in '
      'section 7 revoked more than it restored.', array_to_string(unreadable, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- 11e. The audit trail must be unwritable by every application role.
DO $$
DECLARE offending text[];
BEGIN
  SELECT array_agg(format('%s/%s/%s', grantee, table_name, privilege_type)
                   ORDER BY format('%s/%s/%s', grantee, table_name, privilege_type))
    INTO offending
  FROM information_schema.table_privileges
  WHERE table_schema = 'collect'
    AND table_name IN ('audit_logs', 'api_logs')
    AND grantee IN ('collect_app', 'collect_service', 'collect_platform')
    AND privilege_type IN ('UPDATE', 'DELETE');

  IF offending IS NOT NULL THEN
    RAISE EXCEPTION
      'The audit trail is still mutable by an application role: %.',
      array_to_string(offending, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- 11f. Writing an audit row must still work. An over-broad revoke that also
-- removed INSERT would silence the audit trail, and every assertion above would
-- still pass — the worst possible outcome of a migration meant to protect it.
DO $$
DECLARE can_insert boolean;
BEGIN
  SELECT has_table_privilege('collect_service', 'collect.audit_logs', 'INSERT')
    INTO can_insert;

  IF NOT can_insert THEN
    RAISE EXCEPTION
      'collect_service can no longer INSERT into audit_logs. Audit writes would '
      'silently fail, because recordAudit deliberately never throws.'
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- 11g. Every seeded staff permission must be namespaced `admin:`. The staff and
-- merchant vocabularies must not intersect: a staff permission that looked like
-- a merchant one could be satisfied by the wrong matrix.
DO $$
DECLARE offending text[];
BEGIN
  SELECT array_agg(DISTINCT permission ORDER BY permission) INTO offending
  FROM collect.platform_staff_role_permissions
  WHERE permission NOT LIKE 'admin:%';

  IF offending IS NOT NULL THEN
    RAISE EXCEPTION
      'These staff permissions are not namespaced admin:: %.',
      array_to_string(offending, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- 11h. Support must hold no write permission. Encoded as an assertion because
-- it is a policy decision that a future well-meaning INSERT could quietly undo.
DO $$
DECLARE offending text[];
BEGIN
  SELECT array_agg(permission ORDER BY permission) INTO offending
  FROM collect.platform_staff_role_permissions
  WHERE role = 'support'
    AND (permission LIKE '%:write' OR permission LIKE '%:retry' OR permission LIKE '%:verify');

  IF offending IS NOT NULL THEN
    RAISE EXCEPTION
      'The support role has been given write permissions: %. Support is an '
      'investigation role.', array_to_string(offending, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;
