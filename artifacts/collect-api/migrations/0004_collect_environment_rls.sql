-- ===========================================================================
-- PulsePay Payment Collection — 0004 — environment isolation in row-level security
-- ===========================================================================
--
-- Extends tenant isolation with a second dimension: the data environment.
--
-- WHY THIS IS NOT JUST AN APPLICATION FILTER
--
--   Prompt §14 requires that test and live data cannot be confused: a sandbox
--   credential must not reach production rows, and a live credential must not
--   operate on sandbox rows. Until now that was enforced by remembering to write
--   `WHERE environment = ?` in every query.
--
--   That is exactly the argument already accepted for `business_id`. A missing
--   clause should return nothing, not another tenant's money — and equally, not
--   the same tenant's *live* money to a test key. Sandbox and production rows
--   share every table, so a forgotten predicate is a cross-environment leak:
--   test payments appearing in live settlement reports, or a sandbox integration
--   refunding a real transaction.
--
--   So the predicate moves into the policy, where it cannot be forgotten.
--
-- HOW THE PREDICATE IS CHOSEN PER TABLE
--
--   Detected from the catalogue rather than hard-coded, because a hand-written
--   list is the thing that goes stale:
--
--     · no `environment` column      → tenant predicate only (people and
--                                       identity: businesses, business_users,
--                                       sessions, KYB documents)
--     · `environment NOT NULL`       → tenant AND environment must match
--     · `environment` nullable       → tenant AND (environment IS NULL OR match)
--
--   The nullable case matters. `audit_logs.environment` is nullable because some
--   privileged actions are not environment-specific, and a strict equality
--   predicate would make those rows invisible to the merchant they concern —
--   silently hiding audit history, which is worse than the problem being solved.
-- ===========================================================================

SET LOCAL search_path = collect, public;

-- ---------------------------------------------------------------------------
-- Current environment accessor
-- ---------------------------------------------------------------------------

-- Mirrors collect.current_business_id(): one definition, NULLIF-guarded so an
-- unset value yields NULL rather than raising 22P02 and aborting the
-- transaction. A NULL makes every environment predicate NULL, which exposes no
-- rows — fail-closed.
CREATE OR REPLACE FUNCTION collect.current_environment()
RETURNS collect.environment
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.environment', true), '')::collect.environment
$$;

COMMENT ON FUNCTION collect.current_environment() IS
  'Current data environment from the app.environment session setting. Returns '
  'NULL when unset, which makes every environment predicate NULL and therefore '
  'exposes no rows. Set with set_config inside a transaction.';

-- ---------------------------------------------------------------------------
-- Rebuild every tenant policy with the environment dimension
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  target        record;
  key_column    text;
  env_nullable  text;
  predicate     text;
BEGIN
  FOR target IN
    SELECT DISTINCT p.tablename
      FROM pg_policies p
     WHERE p.schemaname = 'collect'
       AND p.policyname = 'tenant_isolation'
     ORDER BY p.tablename
  LOOP
    -- `businesses` is scoped on its own primary key; everything else on business_id.
    key_column := CASE WHEN target.tablename = 'businesses' THEN 'id' ELSE 'business_id' END;

    SELECT c.is_nullable INTO env_nullable
      FROM information_schema.columns c
     WHERE c.table_schema = 'collect'
       AND c.table_name = target.tablename
       AND c.column_name = 'environment';

    predicate := format('%I = collect.current_business_id()', key_column);

    IF env_nullable = 'NO' THEN
      predicate := predicate || ' AND environment = collect.current_environment()';
    ELSIF env_nullable = 'YES' THEN
      predicate := predicate ||
        ' AND (environment IS NULL OR environment = collect.current_environment())';
    END IF;
    -- env_nullable IS NULL means the table has no environment column at all,
    -- and the tenant predicate alone is correct.

    EXECUTE format('DROP POLICY tenant_isolation ON collect.%I', target.tablename);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON collect.%I
         FOR ALL TO collect_app
         USING (%s) WITH CHECK (%s)',
      target.tablename, predicate, predicate);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Assertions
-- ---------------------------------------------------------------------------

SELECT collect.assert_rls_coverage();

-- Every table that HAS a non-null environment column and a tenant policy must
-- now mention the environment in that policy. Without this check, a table added
-- later would quietly get tenant-only isolation and leak across environments.
DO $$
DECLARE
  missing text[];
BEGIN
  SELECT array_agg(p.tablename ORDER BY p.tablename) INTO missing
  FROM pg_policies p
  WHERE p.schemaname = 'collect'
    AND p.policyname = 'tenant_isolation'
    AND EXISTS (
      SELECT 1 FROM information_schema.columns c
       WHERE c.table_schema = 'collect'
         AND c.table_name = p.tablename
         AND c.column_name = 'environment'
    )
    AND (p.qual IS NULL OR p.qual NOT LIKE '%current_environment%'
         OR p.with_check IS NULL OR p.with_check NOT LIKE '%current_environment%');

  IF missing IS NOT NULL THEN
    RAISE EXCEPTION
      'These tables have an environment column but their tenant policy does not '
      'constrain it: %. Sandbox and production rows would be mutually visible.',
      array_to_string(missing, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;
