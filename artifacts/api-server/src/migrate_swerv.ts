/**
 * Schema for multi-issuer card provisioning and the Swerv webhook pipeline.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * Adding Swerv makes PulsePay a two-real-issuer platform for the first time, and
 * two pieces of the existing schema silently assumed there would only ever be one.
 *
 * 1. **A card did not record who issued it.** `virtual_cards` has a `currency` and
 *    no `provider`, and the issuer was re-derived from the currency on every call
 *    (`cardProviderNameFor(card.currency)`). That is correct only while a currency
 *    has exactly one issuer for all time. The moment `PROVIDER_CARD_ISSUING_USD`
 *    changes from one vendor to another, every USD card ever issued starts being
 *    addressed at the new one — so freezing a card held at the old issuer would send
 *    `POST /cards/{old-issuer-id}/freeze` to the new one, get a 404, and mark the card
 *    FAILED while leaving it spendable at its real issuer. The `provider` column
 *    pins each card to the issuer that actually holds it.
 *
 * 2. **A user's issuer identity had one vendor-named slot.** `users
 *    vendor-named customer-id and status columns are read from about ten places
 *    including that vendor's webhook owner lookup. Another issuer's customer id
 *    written there would be found by that handler and treated as its own customer.
 *    `provider_customers` gives every (user, provider) pair its own row; the legacy
 *    columns stayed authoritative for the incumbent so nothing existing had to change.
 *
 * It also extends `card_webhook_events` — already the UNIQUE(event_key) mutex the
 * the other issuer's handler dedupes against — so the same table can carry the raw event and
 * its processing outcome, which is what makes a webhook auditable after the fact
 * rather than just idempotent in the moment.
 *
 * Every statement is idempotent: safe on a fresh database, a partially-migrated
 * one, or one already migrated.
 *
 * ORDERING: runs BEFORE `drizzle-kit push`, like the sibling migration scripts.
 */
import { pool } from "./db.js";
import { FAILURE_SETTING_SEEDS } from "./cards/failurePolicy.js";
import {
  CARD_PRICING_SETTING_SEEDS,
  DEFAULT_CARD_ISSUANCE_FEE_NGN,
  DEFAULT_CARD_MAINTENANCE_FEE_USD,
  ISSUANCE_FEE_NGN_SUPERSEDED_VALUES,
  MAINTENANCE_FEE_SUPERSEDED_VALUES,
} from "./cards/fees.js";

/** Columns added to `card_webhook_events` for raw-event audit and outcome tracking. */
export const WEBHOOK_EVENT_COLUMNS: Array<{ name: string; type: string; comment: string }> = [
  {
    name: "provider",
    type: "text",
    comment: "Issuer that sent this event, e.g. swerv. Null on rows predating multi-issuer support.",
  },
  {
    name: "raw_payload",
    type: "jsonb",
    comment:
      "The delivered event body, for audit and reconciliation. Confidential fields (e.g. contactless activation_code) are redacted before storage.",
  },
  {
    name: "signature_verified",
    type: "boolean",
    comment: "Whether the delivery passed shared-secret or HMAC verification. Unverified events are rejected, never processed.",
  },
  {
    name: "process_status",
    type: "text",
    comment: "received | processed | ignored | failed — the outcome of handling this event.",
  },
  { name: "process_error", type: "text", comment: "Failure reason when process_status = failed." },
  { name: "processed_at", type: "timestamp", comment: "When handling finished." },
];

export function addWebhookColumnSql(col: { name: string; type: string }): string {
  return `ALTER TABLE card_webhook_events ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}`;
}

/**
 * `COMMENT ON COLUMN` for one column.
 *
 * Interpolated, not bound: `COMMENT ON ... IS $1` is a Postgres syntax error, and
 * shipping that form once aborted `migrate_card_fx` on its first statement and
 * broke all USD card funding. Values here are file constants; the quote doubling
 * guards a future apostrophe.
 */
export function commentWebhookColumnSql(col: { name: string; comment: string }): string {
  return `COMMENT ON COLUMN card_webhook_events.${col.name} IS '${col.comment.replace(/'/g, "''")}'`;
}

export async function runSwervMigrations(): Promise<void> {
  // ── 1. provider_customers ──────────────────────────────────────────────────
  //
  // No FK to users(id): this table is written from webhook and adapter paths that
  // must not fail because of a race with user deletion, and the orphan case is
  // harmless (a row nobody ever looks up again). The UNIQUE index is the important
  // constraint — it makes saveProviderCustomer's ON CONFLICT upsert safe against
  // two concurrent card creations for the same user.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS provider_customers (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      provider text NOT NULL,
      provider_customer_id text NOT NULL,
      status text,
      tier text,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS provider_customers_user_provider_idx
       ON provider_customers (user_id, provider)`,
  );
  // Reverse lookup: webhooks arrive knowing the provider's customer id and have to
  // resolve it back to a PulsePay user.
  await pool.query(
    `CREATE INDEX IF NOT EXISTS provider_customers_provider_customer_idx
       ON provider_customers (provider, provider_customer_id)`,
  );

  // ── 2. virtual_cards.provider ──────────────────────────────────────────────
  const { rows: cardsTable } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'virtual_cards'`,
  );
  if (cardsTable.length > 0) {
    await pool.query(`ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS provider text`);
    await pool.query(
      `COMMENT ON COLUMN virtual_cards.provider IS ` +
        `'Issuer holding this card: swerv | psb. Set at issuance and never changed — ` +
        `a routing change must not retarget existing cards. Null means legacy or fabricated; ` +
        `resolve by currency.'`,
    );

    /*
     * ── The backfill is GONE, and this note is what replaces it ────────────────
     *
     * It used to attribute every NULL-provider card to the issuer that was in force when the
     * column was added, excluding the fabricated `MOCK-`/`PENDING-` ones, which were left NULL
     * deliberately: they were never created at any provider, and `lifecycle
     * .isProviderBackedCard` already treats those prefixes as non-provider-backed, so
     * labelling them would assert an issuer relationship that does not exist.
     *
     * It has been removed, not just emptied, because that issuer was removed from the codebase
     * on 2026-09-07 and this statement would now write a provider name that nothing can
     * resolve. `getCardProvider` REFUSES an unresolvable name rather than re-addressing the
     * card to a different issuer, so the effect would be a card the customer cannot freeze.
     *
     * Removing it loses nothing. Production was audited at the time: every `virtual_cards` row
     * was either `swerv` or a fabricated `MOCK-` card, so this UPDATE matched no rows and had
     * nothing left to do. A card issued from now on has its provider written at issuance.
     */

    await pool.query(
      `CREATE INDEX IF NOT EXISTS virtual_cards_provider_idx ON virtual_cards (provider)`,
    );
  } else {
    console.warn(
      "[Swerv migration] virtual_cards does not exist yet — skipping the provider column. " +
        "drizzle-kit push will create it from the schema.",
    );
  }

  // ── 3. card_webhook_events audit columns ───────────────────────────────────
  //
  // Created by migrate_security.ts. If it is not there yet there is nothing to
  // alter, and failing here would block the boot for no reason.
  const { rows: eventsTable } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'card_webhook_events'`,
  );
  if (eventsTable.length > 0) {
    // Columns first, with nothing that can throw between them — the load-bearing
    // work must complete even if annotating fails.
    for (const col of WEBHOOK_EVENT_COLUMNS) {
      await pool.query(addWebhookColumnSql(col));
    }
    for (const col of WEBHOOK_EVENT_COLUMNS) {
      try {
        await pool.query(commentWebhookColumnSql(col));
      } catch (err) {
        console.warn(
          `[Swerv migration] could not comment card_webhook_events.${col.name}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    await pool.query(
      `CREATE INDEX IF NOT EXISTS card_webhook_events_provider_idx
         ON card_webhook_events (provider, received_at DESC)`,
    );
  } else {
    console.warn(
      "[Swerv migration] card_webhook_events does not exist yet — skipping audit columns. " +
        "migrate_security.ts creates it.",
    );
  }

  // ── 4. provider_customers KYC readiness columns ────────────────────────────
  //
  // PulsePay's view of what the provider has been told (`synced_kyc_tier`) is kept
  // separate from the provider's own verdict (`card_eligible`, derived from their
  // status). Conflating them would let "we submitted Tier 2" pass for "the provider
  // accepted it", which is the difference between a card request that works and one
  // that fails at the issuer.
  for (const col of [
    { name: "synced_kyc_tier", type: "integer", comment: "Highest PulsePay KYC tier successfully synchronised to this provider." },
    { name: "card_eligible", type: "boolean", comment: "Whether the provider considers this customer ready for card issuance. Derived from their reported status, never assumed from a successful submission." },
    { name: "last_synced_at", type: "timestamp", comment: "When the provider last reported something about this customer." },
  ]) {
    await pool.query(
      `ALTER TABLE provider_customers ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}`,
    );
    try {
      await pool.query(
        `COMMENT ON COLUMN provider_customers.${col.name} IS '${col.comment.replace(/'/g, "''")}'`,
      );
    } catch (err) {
      console.warn(
        `[Swerv migration] could not comment provider_customers.${col.name}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ── 5. card_kyc_sync outbox ────────────────────────────────────────────────
  //
  // The UNIQUE index is the idempotency guarantee, not an optimisation: a tier is
  // approved once, but the paths that observe approval can fire repeatedly (the 9PSB
  // webhook and the hourly reconciler share one funnel, and a redelivered webhook
  // re-runs it). Enqueue is an upsert that does nothing on conflict, so at most one
  // sync per (user, provider, tier) is ever performed.
  //
  // No FK to users(id): rows are written from webhook and request paths that must not
  // fail on a race with account deletion, and an orphan is inert.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS card_kyc_sync (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      provider text NOT NULL,
      tier integer NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamp NOT NULL DEFAULT now(),
      last_error text,
      operation text,
      synced_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS card_kyc_sync_user_provider_tier_idx
       ON card_kyc_sync (user_id, provider, tier)`,
  );
  // The worker's query: everything due, oldest first.
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_kyc_sync_due_idx
       ON card_kyc_sync (status, next_attempt_at)`,
  );
  try {
    await pool.query(
      `COMMENT ON TABLE card_kyc_sync IS ` +
        `'Outbox for synchronising APPROVED PulsePay KYC tiers to a card provider. ` +
        `Stores no KYC data — the payload is rebuilt from the authoritative users columns ` +
        `at send time so this table can never become a second copy of a BVN.'`,
    );
  } catch {
    // Cosmetic only; never allowed to fail the migration.
  }

  // ── 6. card_failures ───────────────────────────────────────────────────────
  //
  // A declined authorisation moved no money, so it is not a card_transactions row — but
  // it carries consequences (a possible fee, a possible freeze) that must be decided
  // once and auditable afterwards. The UNIQUE index on the provider's own transaction
  // reference is what stops a redelivered webhook charging the fee twice, counting the
  // failure twice or freezing the card twice.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS card_failures (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      provider text NOT NULL,
      provider_event_key text NOT NULL,
      provider_reference text,
      provider_reason text,
      category text NOT NULL,
      billability text NOT NULL,
      counts_towards_protection boolean NOT NULL DEFAULT false,
      amount numeric(14,4),
      currency text,
      merchant_name text,
      provider_charge_amount numeric(14,4),
      customer_fee_usd numeric(10,2),
      fee_transaction_id integer,
      outstanding_fee_ngn numeric(14,2),
      recovered_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS card_failures_provider_event_idx
       ON card_failures (provider, provider_event_key)`,
  );
  // The counter query: eligible failures for one card inside the window.
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_failures_card_created_idx
       ON card_failures (card_id, created_at DESC)`,
  );
  // The recovery query: who owes what.
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_failures_outstanding_idx
       ON card_failures (user_id, recovered_at)`,
  );
  /*
   * The provider's reference for the declined transaction.
   *
   * Added when it was unclear whether a `card.charges` event would name a transaction by its
   * id or its reference, so that a promotion could match on either. Swerv answered that on
   * 2026-08-31: that event names NEITHER — its identifiers describe the separate fee
   * transaction — so this is no longer a matching path for the charge route. It is retained as
   * reconciliation data, which is what Swerv described `reference` as, and because
   * `confirmFailureBillable` will match on it once they expose a genuine originating
   * identifier.
   *
   * Written as an ADD COLUMN as well as being in the CREATE above, for databases that already
   * have the table from an earlier deploy.
   */
  await pool.query(
    `ALTER TABLE card_failures ADD COLUMN IF NOT EXISTS provider_reference text`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_failures_provider_reference_idx
       ON card_failures (provider, provider_reference)`,
  );

  /*
   * ── The consecutive-decline streak, and the review it escalates to ──────────
   *
   * `DEFAULT 0 NOT NULL` so existing cards start from a clean streak rather than NULL. A
   * NULL here would make `consecutive_declines + 1` evaluate to NULL and the streak would
   * never advance — the kind of thing that looks fine until a card should have frozen and
   * did not.
   *
   * The review column is deliberately nullable: null means "no review outstanding", and a
   * timestamp means "waiting since". A boolean would have needed a second column to answer
   * how long, and an operator triaging a queue asks that first.
   */
  await pool.query(
    `ALTER TABLE virtual_cards
       ADD COLUMN IF NOT EXISTS consecutive_declines integer NOT NULL DEFAULT 0`,
  );
  await pool.query(
    `ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS decline_review_required_at timestamp`,
  );
  /*
   * Partial index: the review queue only ever reads the rows that HAVE a timestamp, and on a
   * healthy platform that is a tiny fraction of the table.
   */
  await pool.query(
    `CREATE INDEX IF NOT EXISTS virtual_cards_decline_review_idx
       ON virtual_cards (decline_review_required_at)
       WHERE decline_review_required_at IS NOT NULL`,
  );

  // ── 7. Failure-policy settings ─────────────────────────────────────────────
  //
  // Seeded so the admin panel can edit them: its Save button is disabled for a key with
  // no stored row, so an unseeded setting is invisible to an operator even though the
  // PATCH route would happily create it.
  const { rows: settingsTable } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'card_settings'`,
  );
  if (settingsTable.length > 0) {
    for (const s of [...FAILURE_SETTING_SEEDS, ...CARD_PRICING_SETTING_SEEDS]) {
      await pool.query(
        `INSERT INTO card_settings (key, value, description)
         VALUES ($1, $2, $3)
         ON CONFLICT (key) DO NOTHING`,
        [s.key, s.value, s.description],
      );
    }

    /*
     * ── Move the maintenance fee forward, without overwriting an operator's choice ──
     *
     * The seed above cannot do this. `ON CONFLICT DO NOTHING` is deliberate — a deploy must
     * never reset prices an operator has set — but it means a price change shipped in
     * `DEFAULT_CARD_MAINTENANCE_FEE_USD` reaches only fresh deployments. Every existing
     * environment kept `'1.5'`, so raising the constant alone would announce a $2.00 fee and
     * keep charging $1.50 forever.
     *
     * There is no column recording whether a stored value was chosen or merely seeded, so the
     * discriminator is the value itself: a row still holding a figure this code once shipped as
     * its own default is one nobody has decided about. Anything else is a decision and is left
     * alone. See MAINTENANCE_FEE_SUPERSEDED_VALUES.
     *
     * Idempotent: after it runs the value is `'2'`, which is not in the superseded list, so a
     * second boot matches nothing. And it will not fight an operator who later prices it back
     * down — `'1.5'` set deliberately would be moved once, which is the one imperfection here
     * and the reason the change is logged rather than silent.
     */
    const maintenanceMove = await pool.query(
      `UPDATE card_settings
          SET value = $1,
              updated_at = now()
        WHERE key = 'card_maintenance_fee_usd'
          AND value = ANY($2::text[])
        RETURNING value`,
      [String(DEFAULT_CARD_MAINTENANCE_FEE_USD), MAINTENANCE_FEE_SUPERSEDED_VALUES],
    );
    if (maintenanceMove.rows.length > 0) {
      console.log(
        `[Swerv migration] card maintenance fee moved to $${DEFAULT_CARD_MAINTENANCE_FEE_USD} ` +
          `(was a superseded default). Charged in naira at card_settings.fx_base_rate.`,
      );
    }

    /*
     * The NGN issuance fee, ₦2,000 → ₦2,500, now that naira cards have an issuer.
     *
     * Same mechanism and same narrow matching as the maintenance move above. The reason it is
     * needed at all is that the seed cannot overwrite: every environment that has already run
     * this script holds `'2000'`, so bumping the constant would announce ₦2,500 and keep
     * charging ₦2,000.
     *
     * Idempotent — after it runs the value is `'2500'`, which is not in the superseded list.
     */
    const ngnIssuanceMove = await pool.query(
      `UPDATE card_settings
          SET value = $1,
              updated_at = now()
        WHERE key = 'card_issuance_fee_ngn'
          AND value = ANY($2::text[])
        RETURNING value`,
      [String(DEFAULT_CARD_ISSUANCE_FEE_NGN), ISSUANCE_FEE_NGN_SUPERSEDED_VALUES],
    );
    if (ngnIssuanceMove.rows.length > 0) {
      console.log(
        `[Swerv migration] NGN card issuance fee moved to ₦${DEFAULT_CARD_ISSUANCE_FEE_NGN} ` +
          `(was a superseded default, set while naira cards had no issuer).`,
      );
    }
  } else {
    console.warn(
      "[Swerv migration] card_settings does not exist — the failed-transaction fee and " +
        "protection rules will fall back to their compiled defaults and the admin panel " +
        "will show nothing to edit.",
    );
  }

  // ── 8. card_withdrawals ────────────────────────────────────────────────────
  //
  // The in-flight state a withdrawal occupies between "instructed" and "confirmed".
  // Without it there is nowhere to hold a withdrawal whose issuer settles by webhook, and
  // the only way to answer "has this been paid out?" was to credit the wallet immediately
  // and hope.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS card_withdrawals (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      provider text,
      amount numeric(14,4) NOT NULL,
      currency text NOT NULL,
      provider_settled_amount numeric(14,4),
      status text NOT NULL DEFAULT 'PENDING',
      fx_base_rate numeric(14,4),
      fx_markup_rate numeric(10,6),
      gross_ngn numeric(14,2),
      fee_ngn numeric(14,2),
      net_ngn numeric(14,2) NOT NULL,
      provider_ref text,
      card_transaction_id integer,
      wallet_transaction_id integer,
      failure_reason text,
      confirmed_at timestamp,
      failed_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )
  `);
  /*
   * At most one in-flight withdrawal per card. Load-bearing, not hygiene.
   *
   * The original reason was correlation: Swerv's withdraw call was believed to return no
   * reference, so the confirming webhook could only be matched by card plus amount, which is
   * ambiguous the moment two are in flight on one card. Swerv has since confirmed the
   * response carries `transaction.id` (see the columns added below), so that is no longer
   * the primary justification.
   *
   * Kept because it still makes "no conflicting pending withdrawal" a database guarantee
   * rather than a check that races — and because `provider_transaction_id` is null both for
   * the window between inserting the hold and the issuer replying, and for issuers that
   * return no id, so the ambiguous fallback match is still reachable.
   */
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS card_withdrawals_one_pending_per_card_idx
       ON card_withdrawals (card_id) WHERE status = 'PENDING'`,
  );
  // One provider reference settles one withdrawal.
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS card_withdrawals_provider_ref_idx
       ON card_withdrawals (provider, provider_ref) WHERE provider_ref IS NOT NULL`,
  );
  /*
   * ── The issuer's own transaction id, captured at authorisation ──────────────
   *
   * Added after the fact rather than being in the CREATE TABLE above, because the table
   * already exists in production. `ADD COLUMN IF NOT EXISTS` so this is safe to re-run and
   * safe on a database that predates it.
   *
   * These exist because Swerv confirmed on 2026-08-31 that `POST /cards/{id}/withdraw`
   * returns a `transaction` object with `id` and `reference`, and that the settling
   * `card.transaction` webhook's `transaction_id` matches the `id`. The adapter had
   * previously documented that response as carrying nothing usable, so settlements were
   * matched by card plus amount — an inference this replaces with a lookup.
   *
   * Existing rows keep NULL, which is correct rather than a gap: those withdrawals were
   * authorised before any id was captured, and the matcher falls back for exactly that case.
   */
  await pool.query(
    `ALTER TABLE card_withdrawals
       ADD COLUMN IF NOT EXISTS provider_transaction_id text`,
  );
  await pool.query(
    `ALTER TABLE card_withdrawals
       ADD COLUMN IF NOT EXISTS provider_auth_reference text`,
  );
  /*
   * One issuer transaction belongs to one withdrawal.
   *
   * Without this, two rows could claim the same `transaction.id` and one settlement would
   * match both — letting the second be confirmed against the first's money.
   */
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS card_withdrawals_provider_txn_idx
       ON card_withdrawals (provider, provider_transaction_id)
       WHERE provider_transaction_id IS NOT NULL`,
  );
  // The reconciler's query: what has been pending too long.
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_withdrawals_status_created_idx
       ON card_withdrawals (status, created_at)`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_withdrawals_user_idx
       ON card_withdrawals (user_id, created_at DESC)`,
  );

  // ── 9. card_obligations + card_obligation_recoveries ───────────────────────
  //
  // A recoverable customer debt, and one audit line per instalment recovered against it.
  // Raised when a provider reverses a withdrawal it had already confirmed and the naira has
  // already been credited: the debt is recorded rather than forced through as an overdraft
  // or silently absorbed.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS card_obligations (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      source text NOT NULL,
      source_ref text NOT NULL,
      card_id text,
      provider text,
      provider_ref text,
      reason text NOT NULL,
      amount_usd numeric(14,4),
      amount_ngn numeric(14,2) NOT NULL,
      fx_base_rate numeric(14,4),
      recovered_ngn numeric(14,2) NOT NULL DEFAULT '0.00',
      outstanding_ngn numeric(14,2) NOT NULL,
      status text NOT NULL DEFAULT 'OUTSTANDING',
      written_off_by text,
      settled_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    )
  `);
  /*
   * One obligation per source event. This is what makes "posted to the ledger exactly once"
   * a database guarantee rather than a convention — a redelivered reversal webhook cannot
   * raise a second debt for the same withdrawal.
   */
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS card_obligations_source_idx
       ON card_obligations (source, source_ref)`,
  );
  // The restriction check and the recovery sweep: what does this user still owe?
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_obligations_user_status_idx
       ON card_obligations (user_id, status)`,
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS card_obligation_recoveries (
      id serial PRIMARY KEY,
      obligation_id integer NOT NULL,
      user_id varchar NOT NULL,
      source text NOT NULL,
      amount_ngn numeric(14,2) NOT NULL,
      transaction_id integer,
      created_at timestamp NOT NULL DEFAULT now()
    )
  `);
  /*
   * Drop the two columns that existed for a USD funding source PulsePay has decided not to
   * build: USD stays on the card, inside the Cards section, and the NGN wallet plus the
   * internal ledger are the source of truth for PulsePay-side money movement. Naira-only
   * recovery can never write either column.
   *
   * Safe to drop rather than leave: they were provably empty when this ran. The only writer
   * is a card withdrawal reversal, and at the time Swerv was not yet routed for issuance, so
   * no reversal had occurred. Kept as IF EXISTS so this is idempotent for databases created
   * after the change.
   */
  await pool.query(
    `ALTER TABLE card_obligation_recoveries DROP COLUMN IF EXISTS amount_usd`,
  );
  await pool.query(
    `ALTER TABLE card_obligation_recoveries DROP COLUMN IF EXISTS fx_rate`,
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS card_obligation_recoveries_obligation_idx
       ON card_obligation_recoveries (obligation_id)`,
  );

  console.log(
    "[Swerv migration] provider_customers (+KYC readiness), virtual_cards.provider, " +
      "card_webhook_events audit columns, card_kyc_sync, card_failures, the " +
      "failure-policy settings, card_withdrawals and card_obligations are in place.",
  );
}
