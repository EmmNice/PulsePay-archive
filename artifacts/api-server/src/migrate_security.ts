import { pool } from "./db.js";

export async function runMigrations() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cmds = [
      // KYC/AML reviewer role. Defaults false: adding a role must never hand it to
      // everybody who already has a row, which is what a DEFAULT true would do here.
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_compliance_admin boolean NOT NULL DEFAULT false",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS transfer_pin_hash varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_attempts integer NOT NULL DEFAULT 0",
      // When the last WRONG transaction PIN was entered, so the four-attempt budget can be a rolling
      // 24-hour window rather than a lifetime total. Nullable, and NULL reads as "no recent failures":
      // customers who already carry accumulated attempts get a clean budget on the first deploy, which
      // is the correct direction — those attempts were counted under a rule that had no expiry.
      // See users.pinLastFailedAt and PIN_ATTEMPT_WINDOW_MS.
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_last_failed_at timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS account_locked_until timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_manually_locked boolean NOT NULL DEFAULT false",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS forces_pin_reset boolean NOT NULL DEFAULT false",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS password_attempts integer NOT NULL DEFAULT 0",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_login_blocked boolean NOT NULL DEFAULT false",
      // Cooling-off expiry for a login block. NULL on a blocked account means an
      // administrator imposed it and only an administrator can lift it.
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS login_blocked_until timestamp",
      // Account deletion lifecycle. See src/accountLifecycle.ts for why closure is
      // restriction-then-retention rather than an immediate erase.
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_state varchar NOT NULL DEFAULT 'ACTIVE'",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_requested_at timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_effective_at timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS retention_until timestamp",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_reason text",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS erased_at timestamp",
      // 9PSB open_wallet (§3) requires gender (0=Male, 1=Female). Without this
      // column every wallet provisioning attempt threw
      // `gender "undefined" could not be mapped to a 9PSB gender code`, so no
      // customer was ever issued an account number. Nullable on purpose: it is
      // backfilled from the BVN record at identity verification, and existing
      // verified users can be re-provisioned once a value is known.
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS gender varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS place_of_birth varchar",
      // Surfaces the reason a detached wallet-provisioning attempt failed, which
      // was previously only a console.warn on the server.
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet_provisioning_error text",
      // BVN verification can span an OTP round-trip and must survive deploys,
      // process restarts, and multiple API replicas. OTPs are never stored; the
      // identity inputs needed after OTP are encrypted with KYC_ENCRYPTION_KEY.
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
      /*
       * Dual control ("four eyes"). See src/fourEyes.ts.
       *
       * Created here rather than left to a Drizzle push because the routes that depend
       * on it refuse to execute without it: on a database where this table is missing,
       * every manual balance adjustment would fail at the INSERT rather than fall back
       * to single-admin behaviour. Failing closed is right, but only if the table
       * arrives with the deploy that starts requiring it.
       */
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
      // The queue is read by state constantly and by nothing else.
      "CREATE INDEX IF NOT EXISTS idx_admin_pending_actions_state ON admin_pending_actions(state, requested_at DESC)",
      /*
       * Admin WebAuthn. See src/adminWebauthn.ts.
       *
       * The UNIQUE on credential_id is load-bearing, not hygiene: a second row for the
       * same authenticator would carry a stale signature counter, and every subsequent
       * assertion would be indistinguishable from a cloned key.
       */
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
      // Safe if a previous deploy created the first draft with NOT NULL. Terminal
      // sessions scrub these values while retaining only non-sensitive metadata.
      "ALTER TABLE identity_verification_sessions ALTER COLUMN bvn_encrypted DROP NOT NULL",
      "ALTER TABLE identity_verification_sessions ALTER COLUMN date_of_birth_encrypted DROP NOT NULL",
      "ALTER TABLE identity_verification_sessions ALTER COLUMN phone_encrypted DROP NOT NULL",
      // ── Card lifecycle ──────────────────────────────────────────────────────
      // The issuer has no "delete my record" concept — termination is DELETE /cards/{id}
      // at the issuer and is irreversible. The row must survive for reconciliation,
      // chargebacks and audit, so "remove this card from my list" is an archive
      // flag. archived_at is only ever set on an already-terminated card.
      "ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS archived_at timestamp",
      // PAN is encrypted at rest from here on; the plaintext column is emptied by
      // runCardPciMigration and must never be written again. CVV is destroyed
      // outright rather than encrypted — PCI DSS forbids retaining it.
      "ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS full_card_number_encrypted text",
      // The last status string the provider reported, stored verbatim, plus when we
      // last confirmed it. Previously nothing recorded what the ISSUER thought, so
      // provider/DB divergence was undetectable.
      "ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS provider_status text",
      "ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS status_synced_at timestamp",
      "ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS updated_at timestamp DEFAULT now()",
      "CREATE INDEX IF NOT EXISTS idx_virtual_cards_user_archived ON virtual_cards(user_id, archived_at)",
      // Card creation was previously unlimited: every POST minted another real
      // payment instrument. Operator-tunable, defaults to one live card per currency.
      `INSERT INTO card_settings (key, value, description)
         VALUES ('max_live_cards_per_currency', '1',
                 'Maximum non-terminated cards a customer may hold per currency')
         ON CONFLICT (key) DO NOTHING`,
      // Idempotency for provider card webhooks. Its handler had none, so a
      // replayed card.debit debited the balance twice and inserted a duplicate row.
      `CREATE TABLE IF NOT EXISTS card_webhook_events (
        id serial PRIMARY KEY,
        event_key text NOT NULL UNIQUE,
        event_type text NOT NULL,
        card_id text,
        received_at timestamp NOT NULL DEFAULT now()
      )`,
      "CREATE INDEX IF NOT EXISTS idx_card_webhook_events_card ON card_webhook_events(card_id)",
      // ── Security event acknowledgement ──────────────────────────────────────
      /*
       * Who has looked at a security event, and when.
       *
       * The console showed the newest hundred events and nothing else. With no way to mark
       * one as seen, there was no such thing as an unread event, so the panel could not tell
       * an operator that anything needed attention — and email was doing that job instead.
       * That is why high-severity alerts were being posted to a personal inbox: the panel
       * was a log viewer, not a queue.
       *
       * Nullable, with no backfill. Every event that already exists is unacknowledged, which
       * is the truthful starting state: nobody has acknowledged them, because until now they
       * could not.
       */
      "ALTER TABLE security_events ADD COLUMN IF NOT EXISTS acknowledged_at timestamp",
      "ALTER TABLE security_events ADD COLUMN IF NOT EXISTS acknowledged_by varchar",
      "ALTER TABLE security_events ADD COLUMN IF NOT EXISTS acknowledged_note text",
      /*
       * Serves the unacknowledged count that drives the tab badge, and the default
       * "outstanding only" view.
       *
       * Partial, on `acknowledged_at IS NULL`. The whole point of the query is to find the
       * rows that have not been dealt with, and in steady state that is a small minority of
       * the fastest-growing table in the system — so indexing only those rows keeps the index
       * proportional to the backlog rather than to the history.
       */
      `CREATE INDEX IF NOT EXISTS security_events_unacked_idx
         ON security_events (severity, created_at DESC)
         WHERE acknowledged_at IS NULL`,
      // ── Personal-detail change requests ─────────────────────────────────────
      /*
       * A customer asking to have their name or date of birth corrected.
       *
       * `changes` stores the before AND after of each field, so the reviewer approves the
       * exact values the customer submitted rather than "a name change" in the abstract —
       * which is what `users.allow_name_edit` amounted to.
       */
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
      /*
       * Supporting evidence for the correction, added after the table shipped.
       *
       * Additive and nullable, so rows submitted before the document became mandatory
       * remain readable and reviewable rather than failing to load.
       *
       * `document_key` is a storage KEY, not a URL. A durable public link to a customer's
       * identity document outlives the review, survives in browser history and cannot be
       * revoked; administrators view it through the existing 60-second signed-token route.
       */
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS document_key text",
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS document_type text",
      /*
       * Why verification failed, for operators only — `review_note` is shown to the
       * customer. Two columns is what makes "never show a technical reason to a customer"
       * enforceable rather than a habit somebody has to remember.
       */
      /*
       * ── The customer's signed letter of authorisation ────────────────────────
       *
       * The authority for a name correction, as a DOCUMENT rather than a tick-box: a short letter
       * the customer writes, signs and dates, asking PulsePay to correct the name on their account.
       * Held apart from `document_key` because the two answer different questions — that one is
       * evidence of the correct spelling, this one is the instruction to act on it — and a reviewer
       * needs both in front of them.
       *
       * `consent_email`, `consent_given_at` and `consent_statement` below came first and are now
       * unread. They are LEFT IN PLACE rather than dropped: rows carrying them are real history, and
       * a destructive migration over an authority record to save three nullable columns is a bad
       * trade. The statements stay so a database created from scratch still matches one that has
       * been through both versions — a schema that differs by deployment age is how a query starts
       * working on staging and failing in production.
       *
       * They were replaced for two reasons. A tick-box records that a screen was passed, not that a
       * person instructed anything. And the wording it asked customers to agree to described
       * PulsePay forwarding their documents to somebody else — PulsePay is the account provider and
       * applies this change itself, so that framing was simply untrue.
       */
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS authorisation_letter_key text",
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS consent_email text",
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS consent_given_at timestamp",
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS consent_statement text",
      "ALTER TABLE profile_change_requests ADD COLUMN IF NOT EXISTS internal_failure_reason text",
      /*
       * At most one request IN FLIGHT per customer.
       *
       * Enforced here rather than only by the handler's 409, because two taps on a slow
       * connection are two concurrent transactions and neither can see the other's uncommitted
       * row. Without this the reviewer gets two identical requests, which is how a queue stops
       * being trusted.
       *
       * The predicate now covers PROCESSING as well as PENDING, and the index is dropped
       * and recreated because a partial index's WHERE clause cannot be altered in place.
       * `PENDING` alone was complete only while it was the sole undecided state; once an
       * approval parks a request in PROCESSING while verification runs, a PENDING-only
       * predicate stops blocking, and a customer could submit a second request against a
       * name that is already mid-change. Both states mean "not yet decided".
       */
      "DROP INDEX IF EXISTS profile_change_requests_one_pending_idx",
      `CREATE UNIQUE INDEX IF NOT EXISTS profile_change_requests_one_pending_idx
         ON profile_change_requests (user_id)
         WHERE status IN ('PENDING', 'PROCESSING')`,
      // ── Delayed name changes ────────────────────────────────────────────────
      /*
       * A name change that is authorised but not live yet.
       *
       * The complete intended name is stored rather than a per-field diff, so that a
       * cleared middle name (`null`) is distinguishable from an untouched one. See
       * `nameChangeSchedule.ts` for why the delay exists and why the schedule lives on
       * `users` rather than on `profile_change_requests`.
       */
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_first_name varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_middle_name varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_last_name varchar",
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_name_effective_at timestamp",
      /*
       * Partial: the promotion sweep runs every two minutes and asks only for rows with a
       * schedule armed, which is a handful at any moment against a table of every
       * customer. Without this the sweep is a full scan of `users` 720 times a day.
       */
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
