-- ===========================================================================
-- PulsePay Payment Collection — 0005 — payment engine enforcement
-- ===========================================================================
--
-- Phase 5 moves the payment lifecycle rules INTO the database.
--
-- WHY, GIVEN THE RULES ARE ALREADY IN TYPESCRIPT
--
--   `payments/stateMachine.ts` is the readable, testable definition and remains
--   the place the rules are authored. But an application-layer check protects
--   exactly one path: the one that goes through the application.
--
--   The paths it does not protect are the ones that matter at 3am. A support
--   engineer running an UPDATE in psql to "unstick" a payment. A one-off
--   backfill script. A future endpoint written by somebody who has not read this
--   module. Each of those can move a payment to `succeeded` with no provider
--   evidence, and the state machine will never see it.
--
--   So the same rules exist here as a trigger. Two definitions is a real cost,
--   and the drift is caught: `payments/dbRules.test.ts` reads the SQL table out
--   of the database and asserts it matches the TypeScript table edge for edge.
--
-- WHAT THIS MIGRATION ENFORCES
--
--   1. Only declared (from → to → evidence) transitions are permitted, on
--      `payments` and on `transactions`.
--   2. Every status change WRITES its own audit row. The application cannot
--      forget to record a transition, because it is not the application doing it.
--   3. A transaction cannot be `successful` without a provider transaction id.
--      This is the "verified signal" requirement as a CHECK constraint: there is
--      no way to record a success without recording what proves it.
--   4. An `indeterminate` idempotency record cannot be deleted, and cannot move
--      back to a state that would release the key.
--   5. Amount discrepancies get a table, so a hold is a row somebody can work
--      rather than a log line.
-- ===========================================================================

SET LOCAL search_path = collect, public;

-- ---------------------------------------------------------------------------
-- Transition evidence
-- ---------------------------------------------------------------------------

CREATE TYPE collect.transition_evidence AS ENUM (
  'merchant_intent',
  'provider_accepted',
  'provider_verified',
  'reconciliation',
  'expiry_sweep',
  'admin_action'
);

COMMENT ON TYPE collect.transition_evidence IS
  'What justifies a status change. provider_accepted means the provider '
  'acknowledged a request and is NOT a statement about money; only '
  'provider_verified and reconciliation are authoritative.';

-- The evidence for the current statement, set by the application exactly as it
-- sets app.business_id. NULLIF-guarded for the same reason: a bare cast of an
-- unset setting raises 22P02 and aborts the transaction.
CREATE OR REPLACE FUNCTION collect.current_transition_evidence()
RETURNS collect.transition_evidence
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.transition_evidence', true), '')::collect.transition_evidence
$$;

COMMENT ON FUNCTION collect.current_transition_evidence() IS
  'Evidence justifying the current status change, from the '
  'app.transition_evidence session setting. NULL when unset, which the '
  'transition trigger treats as a refusal rather than as a default.';

-- ---------------------------------------------------------------------------
-- The transition table, in SQL
-- ---------------------------------------------------------------------------

-- A real table rather than a CASE expression, so the rules can be READ by a
-- query. The drift test does exactly that, and an operator diagnosing a refused
-- transition can ask the database what would have been allowed instead of
-- reading a function body.
CREATE TABLE collect.status_transition_rules (
  machine   text NOT NULL CHECK (machine IN ('payment', 'transaction')),
  from_status text NOT NULL,
  to_status   text NOT NULL,
  evidence    collect.transition_evidence NOT NULL,
  note        text NOT NULL,
  PRIMARY KEY (machine, from_status, to_status, evidence),
  -- A self-edge is a no-op, never a rule. Permitting one here would make the
  -- trigger's no-op short-circuit unreachable and hide the distinction.
  CONSTRAINT status_transition_rules_no_self_edge CHECK (from_status <> to_status)
);

COMMENT ON TABLE collect.status_transition_rules IS
  'The payment and transaction state machines. Mirrors '
  'src/payments/stateMachine.ts; payments/dbRules.test.ts asserts the two agree '
  'edge for edge. Platform-owned: no business_id, and collect_app has SELECT '
  'only so a tenant connection cannot widen the machine it is governed by.';

INSERT INTO collect.status_transition_rules (machine, from_status, to_status, evidence, note) VALUES
  -- Payments ---------------------------------------------------------------
  ('payment', 'initialized', 'pending',    'merchant_intent',   'Instrument issued to the payer.'),
  ('payment', 'initialized', 'pending',    'provider_accepted', 'Instrument issued to the payer.'),
  ('payment', 'initialized', 'cancelled',  'merchant_intent',   'Abandoned before presentation.'),
  ('payment', 'initialized', 'cancelled',  'admin_action',      'Abandoned before presentation.'),
  ('payment', 'initialized', 'expired',    'expiry_sweep',      'Nobody acted on the intent.'),
  ('payment', 'initialized', 'failed',     'provider_verified', 'Provider refused the initiation.'),
  ('payment', 'initialized', 'failed',     'provider_accepted', 'Provider refused the initiation.'),
  ('payment', 'pending',     'processing',  'provider_accepted', 'Payer acted; provider working.'),
  ('payment', 'pending',     'processing',  'provider_verified', 'Payer acted; provider working.'),
  ('payment', 'pending',     'succeeded',   'provider_verified', 'Verified inflow.'),
  ('payment', 'pending',     'succeeded',   'reconciliation',    'Verified inflow, found by sweep.'),
  ('payment', 'pending',     'failed',      'provider_verified', 'Verified decline.'),
  ('payment', 'pending',     'failed',      'reconciliation',    'Verified decline, found by sweep.'),
  ('payment', 'pending',     'cancelled',   'merchant_intent',   'Withdrawn before completion.'),
  ('payment', 'pending',     'cancelled',   'admin_action',      'Withdrawn before completion.'),
  ('payment', 'pending',     'expired',     'expiry_sweep',      'Window closed.'),
  ('payment', 'processing',  'succeeded',   'provider_verified', 'Verified inflow while in flight.'),
  ('payment', 'processing',  'succeeded',   'reconciliation',    'Verified inflow, found by sweep.'),
  ('payment', 'processing',  'failed',      'provider_verified', 'Verified decline while in flight.'),
  ('payment', 'processing',  'failed',      'reconciliation',    'Verified decline, found by sweep.'),
  ('payment', 'processing',  'expired',     'expiry_sweep',      'In flight past the window.'),
  -- Late arrivals. Bank transfers do not respect our expiry window.
  ('payment', 'expired',     'succeeded',   'provider_verified', 'Late transfer genuinely arrived.'),
  ('payment', 'expired',     'succeeded',   'reconciliation',    'Late transfer found by sweep.'),
  ('payment', 'expired',     'failed',      'provider_verified', 'Late attempt, declined.'),
  ('payment', 'expired',     'failed',      'reconciliation',    'Late attempt, declined; sweep.'),
  -- Provider contradiction. Sweep only, never the webhook path.
  ('payment', 'failed',      'succeeded',   'reconciliation',    'Provider contradiction; recorded loudly.'),

  -- Transactions -----------------------------------------------------------
  ('transaction', 'created',    'pending',    'provider_accepted', 'Awaiting an outcome.'),
  ('transaction', 'created',    'pending',    'provider_verified', 'Awaiting an outcome.'),
  ('transaction', 'created',    'successful', 'provider_verified', 'Verified inflow with no prior record.'),
  ('transaction', 'created',    'successful', 'reconciliation',    'Verified inflow found by sweep.'),
  ('transaction', 'created',    'failed',     'provider_verified', 'Declined at the provider.'),
  ('transaction', 'created',    'failed',     'reconciliation',    'Declined; found by sweep.'),
  ('transaction', 'created',    'cancelled',  'merchant_intent',   'Withdrawn before provider contact.'),
  ('transaction', 'created',    'cancelled',  'admin_action',      'Withdrawn before provider contact.'),
  ('transaction', 'created',    'expired',    'expiry_sweep',      'Never acted on.'),
  ('transaction', 'pending',    'successful', 'provider_verified', 'Verified. Credits the merchant.'),
  ('transaction', 'pending',    'successful', 'reconciliation',    'Verified by sweep. Credits the merchant.'),
  ('transaction', 'pending',    'failed',     'provider_verified', 'Verified decline.'),
  ('transaction', 'pending',    'failed',     'reconciliation',    'Verified decline by sweep.'),
  ('transaction', 'pending',    'expired',    'expiry_sweep',      'Timed out awaiting an outcome.'),
  ('transaction', 'pending',    'cancelled',  'merchant_intent',   'Withdrawn while awaiting outcome.'),
  ('transaction', 'pending',    'cancelled',  'admin_action',      'Withdrawn while awaiting outcome.'),
  ('transaction', 'expired',    'successful', 'provider_verified', 'Late arrival.'),
  ('transaction', 'expired',    'successful', 'reconciliation',    'Late arrival found by sweep.'),
  ('transaction', 'expired',    'failed',     'provider_verified', 'Late and declined.'),
  ('transaction', 'expired',    'failed',     'reconciliation',    'Late and declined; sweep.'),
  ('transaction', 'failed',     'successful', 'reconciliation',    'Provider contradiction; sweep only.'),
  ('transaction', 'successful', 'reversed',   'provider_verified', 'Clawed back after settling.'),
  ('transaction', 'successful', 'reversed',   'reconciliation',    'Clawed back; found by sweep.');

-- The invariant that makes the whole table trustworthy, asserted here rather
-- than trusted: nothing may reach a success or a reversal on evidence that is
-- not authoritative. If a future migration adds such a row, it fails.
DO $$
DECLARE
  offenders text[];
BEGIN
  SELECT array_agg(format('%s: %s → %s via %s', machine, from_status, to_status, evidence))
    INTO offenders
  FROM collect.status_transition_rules
  WHERE to_status IN ('succeeded', 'successful', 'reversed')
    AND evidence NOT IN ('provider_verified', 'reconciliation');

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION
      'These rules would let a non-authoritative signal create or destroy money: %. '
      'Only provider_verified and reconciliation may reach a success or a reversal.',
      array_to_string(offenders, '; ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- Equally: the expiry sweep knows only that time passed, so it must not be able
-- to decide any outcome other than expiry.
DO $$
DECLARE
  offenders text[];
BEGIN
  SELECT array_agg(format('%s: %s → %s', machine, from_status, to_status)) INTO offenders
  FROM collect.status_transition_rules
  WHERE evidence = 'expiry_sweep' AND to_status <> 'expired';

  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION
      'The expiry sweep must not decide an outcome: %. A clock is not a source of '
      'financial truth.',
      array_to_string(offenders, '; ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- The transition trigger
-- ---------------------------------------------------------------------------

-- Validates the edge AND writes the audit row.
--
-- Writing the audit row here rather than in the application is the point. A
-- transition log the application is responsible for maintaining is one that
-- eventually has gaps — the endpoint written in a hurry, the backfill, the
-- support fix. A log the database writes has no gaps, because there is no way to
-- change a status without going through this function.
CREATE OR REPLACE FUNCTION collect.enforce_status_transition()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  -- Prefixed because an unprefixed `evidence` would be ambiguous against
  -- status_transition_rules.evidence inside the queries below, and PL/pgSQL
  -- reports that as 42702 at RUN time rather than at CREATE FUNCTION time — so
  -- it would have shipped as "every status change fails".
  v_machine text := CASE TG_TABLE_NAME
                      WHEN 'payments'     THEN 'payment'
                      WHEN 'transactions' THEN 'transaction'
                    END;
  v_evidence collect.transition_evidence := collect.current_transition_evidence();
  v_admissible text;
BEGIN
  -- Not a status change: nothing to validate and nothing to record.
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  IF v_evidence IS NULL THEN
    RAISE EXCEPTION
      'Changing %.status from % to % requires app.transition_evidence to be set. '
      'A status change is a claim about money and must say what justifies it. '
      'Use SET LOCAL app.transition_evidence before the UPDATE.',
      TG_TABLE_NAME, OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM collect.status_transition_rules r
     WHERE r.machine = v_machine
       AND r.from_status = OLD.status::text
       AND r.to_status = NEW.status::text
       AND r.evidence = v_evidence
  ) THEN
    -- Report what WOULD have been accepted. The alternative is an operator
    -- guessing, and guessing here means trying evidence values until one works.
    SELECT string_agg(DISTINCT r.evidence::text, ', ' ORDER BY r.evidence::text)
      INTO v_admissible
    FROM collect.status_transition_rules r
    WHERE r.machine = v_machine
      AND r.from_status = OLD.status::text
      AND r.to_status = NEW.status::text;

    RAISE EXCEPTION
      '% may not move from % to % on evidence %. %',
      v_machine, OLD.status, NEW.status, v_evidence,
      CASE WHEN v_admissible IS NULL
           THEN 'There is no such transition by any route.'
           ELSE 'Admissible evidence: ' || v_admissible || '.'
      END
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION collect.enforce_status_transition() IS
  'Refuses any payment or transaction status change that is not a declared '
  '(from, to, evidence) edge, and refuses one that names no evidence at all.';

-- The audit row, written AFTER the change is committed to the row image so it
-- can never record a transition that did not happen.
CREATE OR REPLACE FUNCTION collect.record_status_transition()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NULL;
  END IF;

  -- Two statements rather than one with a CASE over NEW.
  --
  -- PL/pgSQL resolves every field reference in an expression when it prepares the
  -- statement, not only the branch that will be taken. `CASE TG_TABLE_NAME WHEN
  -- 'payments' THEN NEW.id ELSE NEW.payment_id END` therefore fails on `payments`
  -- with "record new has no field payment_id" — at run time, on every transition,
  -- because `payments` has no such column. An IF keeps each statement referencing
  -- only fields that exist on the table that fired it.
  IF TG_TABLE_NAME = 'payments' THEN
    INSERT INTO collect.payment_state_transitions
      (business_id, environment, payment_id, transaction_id,
       from_status, to_status, source, reason, actor_type, actor_id)
    VALUES
      (NEW.business_id, NEW.environment, NEW.id, NULL,
       OLD.status::text, NEW.status::text,
       collect.current_transition_evidence()::text,
       NULLIF(current_setting('app.transition_reason', true), ''),
       NULLIF(current_setting('app.actor_type', true), '')::collect.actor_type,
       NULLIF(current_setting('app.actor_id', true), ''));
  ELSE
    -- A transaction transition carries BOTH ids, so a merchant-facing timeline can
    -- be assembled from one query on payment_id rather than a union.
    INSERT INTO collect.payment_state_transitions
      (business_id, environment, payment_id, transaction_id,
       from_status, to_status, source, reason, actor_type, actor_id)
    VALUES
      (NEW.business_id, NEW.environment, NEW.payment_id, NEW.id,
       OLD.status::text, NEW.status::text,
       collect.current_transition_evidence()::text,
       NULLIF(current_setting('app.transition_reason', true), ''),
       NULLIF(current_setting('app.actor_type', true), '')::collect.actor_type,
       NULLIF(current_setting('app.actor_id', true), ''));
  END IF;

  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION collect.record_status_transition() IS
  'Writes the payment_state_transitions audit row for every status change. In '
  'the database rather than the application so the log cannot have gaps: an '
  'ad-hoc UPDATE is logged too.';

CREATE TRIGGER payments_enforce_status_transition
  BEFORE UPDATE OF status ON collect.payments
  FOR EACH ROW EXECUTE FUNCTION collect.enforce_status_transition();

CREATE TRIGGER payments_record_status_transition
  AFTER UPDATE OF status ON collect.payments
  FOR EACH ROW EXECUTE FUNCTION collect.record_status_transition();

CREATE TRIGGER transactions_enforce_status_transition
  BEFORE UPDATE OF status ON collect.transactions
  FOR EACH ROW EXECUTE FUNCTION collect.enforce_status_transition();

CREATE TRIGGER transactions_record_status_transition
  AFTER UPDATE OF status ON collect.transactions
  FOR EACH ROW EXECUTE FUNCTION collect.record_status_transition();

-- ---------------------------------------------------------------------------
-- A success must carry its evidence
-- ---------------------------------------------------------------------------

-- The verified-signal requirement, as a constraint rather than a convention.
--
-- There is no way to write `successful` without recording which provider
-- transaction proves it, and no way to write `reversed` without the timestamp of
-- the reversal. A row asserting a merchant was paid, with nothing identifying
-- the payment at the provider, is unreconcilable — and it is exactly what a
-- well-meaning manual fix produces.
ALTER TABLE collect.transactions
  ADD CONSTRAINT transactions_successful_needs_provider_id
  CHECK (
    status <> 'successful'
    OR (provider_transaction_id IS NOT NULL AND completed_at IS NOT NULL)
  );

ALTER TABLE collect.transactions
  ADD CONSTRAINT transactions_reversed_needs_timestamp
  CHECK (status <> 'reversed' OR reversed_at IS NOT NULL);

-- A failure must say why. An unexplained failed transaction cannot be answered
-- when the merchant's customer asks what happened.
ALTER TABLE collect.transactions
  ADD CONSTRAINT transactions_failed_needs_reason
  CHECK (status <> 'failed' OR failure_code IS NOT NULL OR failure_message IS NOT NULL);

-- ---------------------------------------------------------------------------
-- Idempotency: an indeterminate record is not reclaimable
-- ---------------------------------------------------------------------------

-- `decideIdempotency` refuses to release an indeterminate key. This makes the
-- database refuse too, which matters because the thing that would release it is
-- not the request path — it is the TTL reclamation sweep, a background job whose
-- whole purpose is deleting expired rows. One `DELETE ... WHERE expires_at < now()`
-- without an extra predicate and the double-charge guard is gone, silently, for
-- every key at once.
CREATE OR REPLACE FUNCTION collect.protect_indeterminate_idempotency()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state = 'indeterminate' THEN
      RAISE EXCEPTION
        'Idempotency key %/% is indeterminate and cannot be deleted. Its outcome at '
        'the provider is unknown; deleting it would allow a retry that may charge '
        'twice. Resolve it by establishing what happened, then mark it completed.',
        OLD.scope, OLD.request_key
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;

  -- An indeterminate record may be resolved to completed once somebody knows what
  -- happened. It may never go back to in_progress, which is the state that permits
  -- execution.
  IF OLD.state = 'indeterminate' AND NEW.state = 'in_progress' THEN
    RAISE EXCEPTION
      'Idempotency key %/% cannot return to in_progress from indeterminate. That '
      'would release a key whose provider outcome is still unknown.',
      OLD.scope, OLD.request_key
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD.state = 'completed' AND NEW.state <> 'completed' THEN
    RAISE EXCEPTION
      'Idempotency key %/% is completed and cannot be reopened. Its stored response '
      'has already been returned to the caller.',
      OLD.scope, OLD.request_key
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION collect.protect_indeterminate_idempotency() IS
  'Prevents deletion of an indeterminate idempotency record and prevents any '
  'state change that would release a key whose provider outcome is unknown.';

CREATE TRIGGER idempotency_keys_protect_indeterminate
  BEFORE UPDATE OR DELETE ON collect.idempotency_keys
  FOR EACH ROW EXECUTE FUNCTION collect.protect_indeterminate_idempotency();

-- A completed record must carry the response it will replay. Without this, a
-- record can exist that is neither replayable nor re-executable, and the request
-- path has to guess — which is the one thing it must not do.
ALTER TABLE collect.idempotency_keys
  ADD CONSTRAINT idempotency_keys_completed_has_response
  CHECK (state <> 'completed' OR response_status IS NOT NULL);

ALTER TABLE collect.idempotency_keys
  ADD CONSTRAINT idempotency_keys_indeterminate_has_reason
  CHECK (state <> 'indeterminate' OR indeterminate_reason IS NOT NULL);

-- ---------------------------------------------------------------------------
-- Payment discrepancies
-- ---------------------------------------------------------------------------

CREATE TYPE collect.discrepancy_kind AS ENUM (
  'underpaid',
  'overpaid',
  'currency_mismatch',
  'environment_mismatch',
  'webhook_amount_disagrees_with_verify',
  'charged_amount_exceeds_amount',
  'provider_contradiction',
  'duplicate_provider_transaction',
  'missing_locally',
  'missing_at_provider'
);

-- Where a `hold` from the verification gates lands.
--
-- A hold has to be a row rather than a log line. An overpayment is somebody's
-- money sitting in our balance with nobody's name on it, and the only acceptable
-- resolution is a human deciding between refund and credit. A log line is not a
-- queue, does not appear in the admin panel, and is not something anybody is
-- accountable for clearing.
CREATE TABLE collect.payment_discrepancies (
  id                    bigserial PRIMARY KEY,
  public_id             text NOT NULL UNIQUE,
  business_id           bigint NOT NULL REFERENCES collect.businesses(id) ON DELETE CASCADE,
  environment           collect.environment NOT NULL,
  payment_id            bigint REFERENCES collect.payments(id) ON DELETE SET NULL,
  transaction_id        bigint REFERENCES collect.transactions(id) ON DELETE SET NULL,
  provider              text NOT NULL,
  provider_transaction_id text,
  kind                  collect.discrepancy_kind NOT NULL,
  -- Both figures are stored. A discrepancy that records only the difference
  -- cannot be re-derived if the expectation later changes, and the difference is
  -- the least useful of the three numbers when reconstructing what happened.
  expected_amount_minor bigint,
  actual_amount_minor   bigint,
  currency              char(3) NOT NULL REFERENCES collect.currency_config(currency),
  detail                text NOT NULL,
  -- Reuses unattributed_state rather than defining a near-identical enum, so the
  -- admin queues share one vocabulary: open, resolved, returned, written_off.
  state                 collect.unattributed_state NOT NULL DEFAULT 'open',
  resolution_note       text,
  resolved_by           text,
  resolved_at           timestamptz,
  payload               jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),

  -- A resolution without a note is an unexplained decision about money.
  CONSTRAINT payment_discrepancies_resolution_explained
    CHECK (state = 'open' OR (resolved_at IS NOT NULL AND resolution_note IS NOT NULL)),
  -- An amount discrepancy must carry both amounts; a structural one need not.
  CONSTRAINT payment_discrepancies_amounts_present
    CHECK (
      kind NOT IN ('underpaid', 'overpaid')
      OR (expected_amount_minor IS NOT NULL AND actual_amount_minor IS NOT NULL)
    )
);

COMMENT ON TABLE collect.payment_discrepancies IS
  'Holds and recorded disagreements from the verification gates. A hold is a row '
  'in an actionable queue, never a log line: an overpayment is a payer''s money '
  'in our balance and needs a human decision.';

CREATE INDEX payment_discrepancies_open_idx
  ON collect.payment_discrepancies (environment, kind, created_at)
  WHERE state = 'open';

CREATE INDEX payment_discrepancies_business_idx
  ON collect.payment_discrepancies (business_id, environment, created_at DESC);

CREATE INDEX payment_discrepancies_provider_txn_idx
  ON collect.payment_discrepancies (provider, environment, provider_transaction_id)
  WHERE provider_transaction_id IS NOT NULL;

CREATE TRIGGER payment_discrepancies_touch_updated_at
  BEFORE UPDATE ON collect.payment_discrepancies
  FOR EACH ROW EXECUTE FUNCTION collect.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Row-level security for the new tables
-- ---------------------------------------------------------------------------

ALTER TABLE collect.payment_discrepancies ENABLE ROW LEVEL SECURITY;
ALTER TABLE collect.payment_discrepancies FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON collect.payment_discrepancies
  FOR ALL TO collect_app
  USING      (business_id = collect.current_business_id()
              AND environment = collect.current_environment())
  WITH CHECK (business_id = collect.current_business_id()
              AND environment = collect.current_environment());

CREATE POLICY service_access ON collect.payment_discrepancies
  FOR ALL TO collect_service USING (true) WITH CHECK (true);

-- `status_transition_rules` is platform configuration, not tenant data. It gets
-- RLS so the coverage assertion holds, but the tenant policy is read-only:
-- a tenant connection must never be able to add an edge to the machine that
-- governs it, which would be a privilege escalation dressed as a config change.
ALTER TABLE collect.status_transition_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE collect.status_transition_rules FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_read_only ON collect.status_transition_rules
  FOR SELECT TO collect_app USING (true);

CREATE POLICY service_access ON collect.status_transition_rules
  FOR ALL TO collect_service USING (true) WITH CHECK (true);

REVOKE ALL ON collect.status_transition_rules FROM collect_app;
GRANT SELECT ON collect.status_transition_rules TO collect_app;

-- ---------------------------------------------------------------------------
-- Assertions
-- ---------------------------------------------------------------------------

SELECT collect.assert_rls_coverage();

-- The environment-in-policy check from 0004, repeated for the tables added here.
DO $$
DECLARE
  missing text[];
BEGIN
  SELECT array_agg(p.tablename ORDER BY p.tablename) INTO missing
  FROM pg_policies p
  WHERE p.schemaname = 'collect'
    AND p.policyname = 'tenant_isolation'
    AND p.tablename = 'payment_discrepancies'
    AND (p.qual IS NULL OR p.qual NOT LIKE '%current_environment%'
         OR p.with_check IS NULL OR p.with_check NOT LIKE '%current_environment%');

  IF missing IS NOT NULL THEN
    RAISE EXCEPTION
      'payment_discrepancies has an environment column but its tenant policy does '
      'not constrain it: %.', array_to_string(missing, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- Both status tables must carry both triggers. A table with the validating
-- trigger but not the recording one would enforce the rules while producing no
-- audit trail, which is the harder failure to notice.
DO $$
DECLARE
  expected text[] := ARRAY[
    'payments_enforce_status_transition',
    'payments_record_status_transition',
    'transactions_enforce_status_transition',
    'transactions_record_status_transition'
  ];
  missing text[];
BEGIN
  SELECT array_agg(e) INTO missing
  FROM unnest(expected) AS e
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'collect' AND t.tgname = e AND NOT t.tgisinternal
  );

  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'Missing status transition triggers: %.',
      array_to_string(missing, ', ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- The tenant role must not be able to write the rule table.
DO $$
BEGIN
  IF has_table_privilege('collect_app', 'collect.status_transition_rules', 'INSERT')
     OR has_table_privilege('collect_app', 'collect.status_transition_rules', 'UPDATE')
     OR has_table_privilege('collect_app', 'collect.status_transition_rules', 'DELETE') THEN
    RAISE EXCEPTION
      'collect_app can write collect.status_transition_rules. A tenant connection '
      'must not be able to widen the state machine that governs it.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT has_table_privilege('collect_app', 'collect.status_transition_rules', 'SELECT') THEN
    RAISE EXCEPTION
      'collect_app cannot read collect.status_transition_rules, so the transition '
      'trigger will fail for every tenant status change.'
      USING ERRCODE = 'check_violation';
  END IF;
END $$;
