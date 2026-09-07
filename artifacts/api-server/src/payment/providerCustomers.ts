/**
 * Provider customer identity — the mapping from a PulsePay user to the id that
 * user has at a card issuer.
 *
 * ## Why this module exists
 *
 * PulsePay stored exactly one issuer customer id, in two vendor-named columns on
 * `users` (a customer id and a KYC status), read from about ten places including
 * that issuer's webhook owner lookup. That was survivable while exactly one issuer
 * existed. It stopped being survivable the moment a second one did: the new issuer's
 * customer id written into the old issuer's column would be found by the old issuer's
 * webhook handler and treated as its own, and a user with an identity at both issuers
 * had nowhere to put the second.
 *
 * Identity is therefore stored per (user, provider) in `provider_customers`. This is
 * now the ONLY storage — the legacy columns were dropped from the model on 2026-09-07
 * with the issuer that was the last thing writing them.
 *
 * ## Why the legacy fallbacks are gone rather than kept "just in case"
 *
 * They were not harmless. Each read path tried this table first and fell back to the
 * legacy column, and each write path mirrored into it — but only for the retired
 * issuer. So the mirror stopped being updated the moment that issuer stopped being
 * used, while its readers carried on. Production ended up with a customer whose
 * legacy status said PENDING and whose real `provider_customers` row said APPROVED,
 * `card_eligible = true`, under a different customer id. The compliance queue showed
 * the stale one. A fallback that can disagree with the source of truth is not a safety
 * net; it is a second, quieter answer.
 *
 * ## PulsePay user ids stay primary
 *
 * `users.id` remains the only identifier PulsePay reasons about. A provider
 * customer id is a *foreign* identifier: it is looked up when we need to talk to
 * that provider and is never used to identify a person internally. That is why
 * the lookup is keyed `(userId, provider)` and not the other way round.
 */

import { eq, sql } from "drizzle-orm";
import { users } from "@workspace/db";
import type { ProviderName } from "./types/IPaymentProvider.js";

/**
 * The database handle, resolved on first use rather than at import.
 *
 * `../db.js` throws at module scope when `DATABASE_URL` is unset. Importing it
 * statically here made that throw transitive: `SwervAdapter` imports this module,
 * `PaymentProviderFactory` imports the adapter, and so every consumer of the
 * factory — including pure routing tests that touch no database at all — suddenly
 * required a live connection string to load. Two existing test files failed for
 * exactly that reason.
 *
 * An adapter must be importable without a database. Deferring the import keeps the
 * dependency where it belongs: at the point somebody actually reads or writes a
 * customer mapping.
 */
async function database() {
  const { db } = await import("../db.js");
  return db;
}

/** A user's identity at one provider. */
export interface ProviderCustomerRecord {
  userId: string;
  provider: ProviderName;
  customerId: string;
  /** Provider-reported status, verbatim. Null when never reported. */
  status: string | null;
  /** Provider-reported KYC tier, verbatim. Null when the provider has no tiers. */
  tier: string | null;
  /** Highest PulsePay KYC tier we have successfully sent to this provider. */
  syncedKycTier: number | null;
  /**
   * The provider's verdict on card issuance. `null` means not yet known, which is
   * deliberately distinct from `false` (the provider said no).
   */
  cardEligible: boolean | null;
}

/** Read a user's customer id at a provider. */
export async function getProviderCustomerId(
  userId: string,
  provider: ProviderName,
): Promise<string | null> {
  const db = await database();
  const row = await readMappingRow(db, userId, provider);
  return row?.provider_customer_id ? String(row.provider_customer_id) : null;
}

/** Read the full record, including provider-reported status and tier. */
export async function getProviderCustomer(
  userId: string,
  provider: ProviderName,
): Promise<ProviderCustomerRecord | null> {
  const db = await database();
  const row = await readMappingRow(db, userId, provider);
  if (row?.provider_customer_id) {
    return {
      userId,
      provider,
      customerId: String(row.provider_customer_id),
      status: row.status === null || row.status === undefined ? null : String(row.status),
      tier: row.tier === null || row.tier === undefined ? null : String(row.tier),
      syncedKycTier:
        row.synced_kyc_tier === null || row.synced_kyc_tier === undefined
          ? null
          : Number(row.synced_kyc_tier),
      cardEligible:
        row.card_eligible === null || row.card_eligible === undefined
          ? null
          : Boolean(row.card_eligible),
    };
  }

  return null;
}

/**
 * Record (or update) a user's identity at a provider.
 *
 * `ON CONFLICT (user_id, provider)` makes this idempotent, which matters because
 * two concurrent card creations for the same user would otherwise race to insert
 * and one would fail on the unique index. `COALESCE` on status/tier means a later
 * call that knows less does not erase what an earlier one recorded.
 *
 * ## Failure is fatal, and that is a change
 *
 * This used to log the failure and return normally for one provider, because that
 * provider had a second place to store the id and losing the row was survivable. There
 * is no second place any more: if this write does not land, the customer exists at the
 * issuer and PulsePay has no record of it, and the next attempt creates a duplicate at
 * the issuer. Better to fail the operation the caller is in the middle of.
 */
export async function saveProviderCustomer(args: {
  userId: string;
  provider: ProviderName;
  customerId: string;
  status?: string | null;
  tier?: string | null;
  /** Highest PulsePay KYC tier successfully synchronised to this provider. */
  syncedKycTier?: number | null;
  /**
   * The provider's own verdict on whether this customer may be issued a card.
   *
   * `null`/`undefined` means "not known", and is preserved rather than treated as
   * false — see the COALESCE below. Recording an unknown as "not eligible" would tell
   * a customer their verification had been rejected when it had merely not been
   * reported on.
   */
  cardEligible?: boolean | null;
}): Promise<void> {
  const db = await database();
  const { userId, provider, customerId } = args;
  const status = args.status ?? null;
  const tier = args.tier ?? null;
  const syncedKycTier = args.syncedKycTier ?? null;
  const cardEligible = args.cardEligible ?? null;

  /*
   * Logged before it is rethrown.
   *
   * The most likely cause is `provider_customers` not existing — its migration is
   * deliberately non-fatal at boot — and the caller's error will be about card
   * creation, not about a missing table. Naming the real cause here is what turns
   * "card creation is 503-ing" into a one-line diagnosis.
   */
  try {
    await db.execute(sql`
      INSERT INTO provider_customers
        (user_id, provider, provider_customer_id, status, tier,
         synced_kyc_tier, card_eligible, last_synced_at, created_at, updated_at)
      VALUES
        (${userId}, ${provider}, ${customerId}, ${status}, ${tier},
         ${syncedKycTier}, ${cardEligible}, now(), now(), now())
      ON CONFLICT (user_id, provider) DO UPDATE SET
        provider_customer_id = EXCLUDED.provider_customer_id,
        status = COALESCE(EXCLUDED.status, provider_customers.status),
        tier   = COALESCE(EXCLUDED.tier,   provider_customers.tier),
        -- Never let a later sync lower the recorded tier: tiers only go up, and a
        -- Tier 1 re-sync arriving after Tier 2 must not erase the Tier 2 record.
        synced_kyc_tier = GREATEST(
          COALESCE(EXCLUDED.synced_kyc_tier, 0),
          COALESCE(provider_customers.synced_kyc_tier, 0)
        ),
        -- COALESCE, so an unknown verdict preserves the last known one rather than
        -- overwriting "eligible" with "we did not ask".
        card_eligible = COALESCE(EXCLUDED.card_eligible, provider_customers.card_eligible),
        last_synced_at = now(),
        updated_at = now()
    `);
  } catch (err) {
    console.error(
      `[ProviderCustomers] could not persist the ${provider} customer mapping for user ${userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    throw err;
  }
}

/**
 * Find the PulsePay user behind a provider customer id.
 *
 * Needed by webhook handlers, which are told who the *provider's* customer is and
 * have to resolve that back to a local user before touching anything. Returns
 * null rather than throwing: an unrecognised customer id in a webhook is a fact
 * to log, not a crash.
 */
export async function findUserByProviderCustomerId(
  provider: ProviderName,
  customerId: string,
): Promise<string | null> {
  const db = await database();
  const rows = await db.execute(sql`
    SELECT user_id
    FROM provider_customers
    WHERE provider = ${provider} AND provider_customer_id = ${customerId}
    LIMIT 1
  `);
  const row = firstRow(rows);
  return row?.user_id ? String(row.user_id) : null;
}

/**
 * Read one `provider_customers` row, tolerating the table not existing.
 *
 * ## Why the failure is swallowed
 *
 * `runSwervMigrations` creates this table and is deliberately non-fatal at boot, on
 * the reasoning that a failed migration should not stop the server coming up. A read
 * that throws would undo that: it turned `POST /api/cards/create` into
 * `503 CARD_PREREGISTRATION_FAILED` for every card.
 *
 * Returning null answers "this user has no recorded identity at that provider", which
 * is the same thing the caller does when the row genuinely does not exist — it
 * re-registers the customer. That is the right degradation for a READ. It is not the
 * right one for a write, and `saveProviderCustomer` rethrows for exactly that reason:
 * a lost write leaves a customer at the issuer that PulsePay cannot see, and the next
 * attempt duplicates them.
 *
 * The error is logged on every call so the cause is visible rather than silent.
 */
async function readMappingRow(
  db: { execute: (q: unknown) => Promise<unknown> },
  userId: string,
  provider: ProviderName,
): Promise<Record<string, unknown> | null> {
  try {
    const rows = await db.execute(sql`
      SELECT provider_customer_id, status, tier, synced_kyc_tier, card_eligible
      FROM provider_customers
      WHERE user_id = ${userId} AND provider = ${provider}
      LIMIT 1
    `);
    return firstRow(rows);
  } catch (err) {
    console.error(
      `[ProviderCustomers] could not read provider_customers for ${provider} ` +
        `(falling back to legacy storage): ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * Normalise the shape `db.execute` returns.
 *
 * The driver returns `{ rows: [...] }` in some configurations and a bare array in
 * others; handling both keeps this module working regardless of which pool the
 * caller wired up.
 */
function firstRow(result: unknown): Record<string, unknown> | null {
  if (!result) return null;
  const rows = Array.isArray(result)
    ? result
    : Array.isArray((result as { rows?: unknown[] }).rows)
      ? (result as { rows: unknown[] }).rows
      : [];
  const row = rows[0];
  return row && typeof row === "object" ? (row as Record<string, unknown>) : null;
}
