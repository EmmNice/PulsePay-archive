-- ===========================================================================
-- PulsePay Payment Collection — 0002 — roles and row-level security
-- ===========================================================================
--
-- Tenant isolation is a critical security requirement (prompt §6, §25), so it is
-- enforced in the database and not only in application code. A missing WHERE
-- clause must return zero rows rather than another merchant's money.
--
-- WHAT WAS EMPIRICALLY VERIFIED BEFORE WRITING THIS
--
--   1. `current_setting('app.business_id', true)` returns the EMPTY STRING when
--      unset, not NULL. A bare `::bigint` cast therefore raises 22P02 and
--      aborts the whole transaction. NULLIF converts it to NULL first, the
--      comparison evaluates to NULL, and the row is simply not visible. That is
--      fail-closed AND clean, which the bare cast is not.
--
--   2. A policy needs BOTH `USING` and `WITH CHECK`. `USING` filters reads and
--      the rows an UPDATE/DELETE can see; only `WITH CHECK` stops a tenant
--      INSERTING a row that claims to belong to someone else. Verified: without
--      it the forged insert succeeds; with it Postgres raises 42501.
--
--   3. `ENABLE ROW LEVEL SECURITY` alone does not apply to the table owner.
--      `FORCE ROW LEVEL SECURITY` is also required.
--
--   4. A SUPERUSER bypasses RLS even with FORCE. The application must therefore
--      NOT connect as a superuser or as the table owner. This is an operational
--      requirement, not a suggestion — see the role notes below.
--
--   5. `SET LOCAL` does not survive COMMIT, so tenant scope cannot leak between
--      requests that share a pooled connection.
--
-- ROLES
--
--   collect_app      Request-scoped. RLS enforced. Sees only the tenant named
--                    by `app.business_id`. This is what COLLECT_DATABASE_URL
--                    must authenticate as.
--
--   collect_service  Background workers, inbound webhook ingestion,
--                    reconciliation, settlement sync and platform admin reads.
--                    These legitimately span tenants — an inbound webhook has
--                    no tenant context until it has been attributed.
--
-- `collect_service` is granted access through an explicit permissive policy
-- rather than the BYPASSRLS role attribute, deliberately: BYPASSRLS requires
-- superuser to grant and is invisible in the schema, whereas a policy is
-- reviewable in a migration and greppable in the database.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Roles
-- ---------------------------------------------------------------------------

-- Idempotent: managed Postgres may already have these, and a migration must be
-- safe to re-run.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'collect_app') THEN
    CREATE ROLE collect_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'collect_service') THEN
    CREATE ROLE collect_service NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA collect TO collect_app, collect_service;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA collect
  TO collect_app, collect_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA collect
  TO collect_app, collect_service;

-- Future tables inherit the grants, so a later migration cannot accidentally
-- create a table the application cannot read.
ALTER DEFAULT PRIVILEGES IN SCHEMA collect
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO collect_app, collect_service;
ALTER DEFAULT PRIVILEGES IN SCHEMA collect
  GRANT USAGE, SELECT ON SEQUENCES TO collect_app, collect_service;

-- The tenant role must never be able to change the schema or escalate.
REVOKE CREATE ON SCHEMA collect FROM collect_app, collect_service;

-- Migration bookkeeping is not application data.
--
-- `collect.schema_migrations` is created by the migration runner before 0001,
-- so the blanket grant above reached it. Neither application role has any
-- business reading or writing it, so the privilege is taken away outright —
-- which is a stronger guarantee than a policy, and avoids a subtle trap:
-- FORCE ROW LEVEL SECURITY applies to the table owner too, so forcing RLS on
-- this table would lock out the migration connection itself, whose role name we
-- cannot know here.
REVOKE ALL ON collect.schema_migrations FROM collect_app, collect_service;
ALTER TABLE collect.schema_migrations ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- Tenant scope accessor
-- ---------------------------------------------------------------------------

-- The single definition of "who is the current tenant".
--
-- STABLE rather than IMMUTABLE because it reads session state. Defined once so
-- every policy shares one implementation, and so the NULLIF guard cannot be
-- forgotten on a table added later.
CREATE OR REPLACE FUNCTION collect.current_business_id()
RETURNS bigint
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.business_id', true), '')::bigint
$$;

COMMENT ON FUNCTION collect.current_business_id() IS
  'Current tenant from the app.business_id session setting. Returns NULL when '
  'unset, which makes every tenant policy evaluate to NULL and therefore '
  'expose no rows. Set with SET LOCAL inside a transaction.';

-- ---------------------------------------------------------------------------
-- Policies
-- ---------------------------------------------------------------------------

-- Applied by loop rather than by hand.
--
-- Thirty-plus tables times two policies is a lot of near-identical SQL, and the
-- failure mode of hand-writing it is omitting one table — which is silent, and
-- is a cross-tenant data leak. A loop cannot skip a table in its list, and the
-- accompanying test asserts that EVERY table in the schema ends up with RLS
-- enabled, forced, and both policies present. The test is the real guarantee.
DO $$
DECLARE
  -- Tables scoped by a `business_id` column.
  tenant_tables text[] := ARRAY[
    'business_users', 'business_invites', 'business_directors',
    'business_documents', 'api_keys', 'provider_accounts', 'virtual_accounts',
    'customers', 'payments', 'transactions', 'payment_attempts',
    'payment_state_transitions', 'provider_transactions', 'fee_rules',
    'transaction_fees', 'ledger_accounts', 'ledger_transactions',
    'ledger_entries', 'settlements', 'settlement_items', 'payouts', 'refunds',
    'disputes', 'payment_links', 'webhook_endpoints', 'webhook_events',
    'webhook_deliveries', 'idempotency_keys', 'api_logs', 'audit_logs',
    'compliance_events'
  ];
  -- Platform-owned. No tenant may read these directly; they are reached only
  -- through the service role, and merchant-facing data derived from them is
  -- served by the application after scoping.
  platform_tables text[] := ARRAY[
    'currency_config', 'payment_methods', 'provider_capabilities',
    'platform_config', 'kyb_requirements', 'role_permissions',
    'unattributed_inflows', 'provider_webhook_events', 'reconciliation_runs'
  ];
  t text;
BEGIN
  -- `businesses` is scoped on its own primary key rather than a business_id
  -- column, so it is handled separately instead of being special-cased inside
  -- the loop.
  EXECUTE 'ALTER TABLE collect.businesses ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE collect.businesses FORCE ROW LEVEL SECURITY';
  EXECUTE 'CREATE POLICY tenant_isolation ON collect.businesses
             FOR ALL TO collect_app
             USING      (id = collect.current_business_id())
             WITH CHECK (id = collect.current_business_id())';
  EXECUTE 'CREATE POLICY service_access ON collect.businesses
             FOR ALL TO collect_service USING (true) WITH CHECK (true)';

  FOREACH t IN ARRAY tenant_tables
  LOOP
    EXECUTE format('ALTER TABLE collect.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE collect.%I FORCE ROW LEVEL SECURITY', t);

    -- USING filters what is visible and what UPDATE/DELETE can touch.
    -- WITH CHECK is what refuses an INSERT or UPDATE that would hand a row to
    -- another tenant. A row with a NULL business_id is platform-owned and is
    -- therefore invisible to every tenant, which is the intended behaviour.
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON collect.%I
         FOR ALL TO collect_app
         USING      (business_id = collect.current_business_id())
         WITH CHECK (business_id = collect.current_business_id())', t);

    EXECUTE format(
      'CREATE POLICY service_access ON collect.%I
         FOR ALL TO collect_service USING (true) WITH CHECK (true)', t);
  END LOOP;

  FOREACH t IN ARRAY platform_tables
  LOOP
    EXECUTE format('ALTER TABLE collect.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE collect.%I FORCE ROW LEVEL SECURITY', t);

    -- Privileges are REVOKED from the tenant role outright, rather than merely
    -- leaving it without a policy.
    --
    -- Without a policy the tenant role would get zero rows, which is safe but
    -- quiet — and quiet is wrong here. "Zero rows from currency_config" reads
    -- exactly like "no currencies are enabled", so a query issued under the
    -- wrong role would look like a configuration problem and be debugged in the
    -- wrong place. Revoking makes the same mistake fail immediately with a
    -- privilege error naming the table.
    --
    -- Platform reference data still reaches merchants: the API reads it with
    -- the service role and scopes the response.
    EXECUTE format('REVOKE ALL ON collect.%I FROM collect_app', t);

    EXECUTE format(
      'CREATE POLICY service_access ON collect.%I
         FOR ALL TO collect_service USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Guard: every table in the schema must be covered
-- ---------------------------------------------------------------------------

-- Fails the migration if a table was added to 0001 but forgotten in the arrays
-- above. Without this, adding a table and forgetting to list it would silently
-- create an unprotected table, which is precisely the mistake that turns an
-- application bug into a cross-tenant breach.
DO $$
DECLARE
  unprotected text[];
BEGIN
  SELECT array_agg(c.relname ORDER BY c.relname) INTO unprotected
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'collect'
    AND c.relkind = 'r'
    -- The one documented exception. It holds no application data, both app
    -- roles have had every privilege revoked, and it cannot be FORCEd without
    -- locking out the migration runner that owns it.
    AND c.relname <> 'schema_migrations'
    AND (c.relrowsecurity = false OR c.relforcerowsecurity = false);

  IF unprotected IS NOT NULL THEN
    RAISE EXCEPTION
      'Row-level security is not enabled and forced on: %. '
      'Add each table to tenant_tables or platform_tables in this migration.',
      array_to_string(unprotected, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;
