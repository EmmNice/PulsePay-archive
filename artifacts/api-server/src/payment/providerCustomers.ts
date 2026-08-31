/**
 * Provider customer identity — the mapping from a PulsePay user to the id that
 * user has at a card issuer.
 *
 * ## Why this module exists
 *
 * PulsePay stored exactly one issuer customer id, in two vendor-named columns on
 * `users`:
 *
 *   users.allawee_customer_id
 *   users.allawee_status
 *
 * Those columns are read from about ten places, including the Allawee webhook's
 * `WHERE users.allaweeCustomerId = ...` lookup. That was survivable while exactly
 * one issuer existed. It stops being survivable the moment a second one does: a
 * Swerv customer id written into `allawee_customer_id` would be found by the
 * Allawee webhook handler and treated as an Allawee customer, and a user who has
 * an identity at both issuers has nowhere to put the second one.
 *
 * So identity is stored per (user, provider) in `provider_customers`, and the
 * legacy columns remain the storage for Allawee specifically. Nothing that reads
 * them today has to change, and nothing new has to know they exist.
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

/**
 * Read a user's customer id at a provider.
 *
 * For `allawee` this falls back to the legacy `users.allawee_customer_id` column
 * when no `provider_customers` row exists, so existing users keep working with no
 * backfill required.
 */
export async function getProviderCustomerId(
  userId: string,
  provider: ProviderName,
): Promise<string | null> {
  const db = await database();
  const row = await readMappingRow(db, userId, provider);
  if (row?.provider_customer_id) return String(row.provider_customer_id);

  if (provider === "allawee") {
    const [user] = await db
      .select({ legacyId: users.allaweeCustomerId })
      .from(users)
      .where(eq(users.id, userId));
    return user?.legacyId ?? null;
  }

  return null;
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

  if (provider === "allawee") {
    const [user] = await db
      .select({ legacyId: users.allaweeCustomerId, legacyStatus: users.allaweeStatus })
      .from(users)
      .where(eq(users.id, userId));
    if (user?.legacyId) {
      return {
        userId,
        provider,
        customerId: user.legacyId,
        status: user.legacyStatus ?? null,
        tier: null,
        // Legacy Allawee rows predate KYC-sync tracking; unknown, not zero/false.
        syncedKycTier: null,
        cardEligible: null,
      };
    }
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
 * For `allawee`, the legacy columns are written as well, so the existing webhook
 * lookups and KYC code paths keep seeing what they expect. This is a deliberate
 * dual-write for one provider, not the general pattern.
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
   * The mapping write must not be able to lose an Allawee registration.
   *
   * If `provider_customers` is missing (its migration is non-fatal at boot), an
   * unguarded failure here would abort before the legacy dual-write below — so a
   * customer created at Allawee would exist at the provider with no record of it
   * anywhere in PulsePay, and the next attempt would create a duplicate.
   *
   * For a NEW provider a failure is genuinely fatal — there is no fallback slot —
   * so it is rethrown after the Allawee branch has had its chance to run.
   */
  let mappingError: unknown = null;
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
    mappingError = err;
    console.error(
      `[ProviderCustomers] could not persist the ${provider} customer mapping for user ${userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (provider === "allawee") {
    /*
     * `allawee_status` keeps the vocabulary its READERS understand.
     *
     * This column is not internal bookkeeping: `GET /api/kyc/status` returns it,
     * the mobile client types it as a closed union
     * (`'PENDING' | 'PENDING_ADDRESS' | 'PENDING_REVIEW' | 'VERIFIED' | null`), and
     * the admin compliance queue renders it as a badge. The code this replaced
     * wrote the literal `"VERIFIED"`.
     *
     * Writing the provider's verbatim status here instead would put values none of
     * those readers recognise into a column they switch on — so the provider status
     * is mapped onto that union, and an unmappable value leaves the column
     * untouched rather than corrupting it.
     */
    const legacyStatus = toLegacyAllaweeStatus(status);
    await db
      .update(users)
      .set({
        allaweeCustomerId: customerId,
        ...(legacyStatus ? { allaweeStatus: legacyStatus } : {}),
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));
    // The legacy columns are authoritative for Allawee, so the registration is
    // safely recorded even if the mapping table was unavailable.
    return;
  }

  if (mappingError) throw mappingError;
}

/**
 * Map a provider customer status onto the closed vocabulary `users.allawee_status`
 * readers expect. Returns null when there is no safe mapping, which leaves the
 * existing value in place.
 */
function toLegacyAllaweeStatus(status: string | null): string | null {
  switch ((status ?? "").trim().toUpperCase()) {
    case "APPROVED":
    case "ACTIVE":
    case "VERIFIED":
      return "VERIFIED";
    case "PENDING_ADDRESS":
      return "PENDING_ADDRESS";
    case "PENDING":
      return "PENDING";
    case "PENDING_REVIEW":
      return "PENDING_REVIEW";
    default:
      return null;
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
  if (row?.user_id) return String(row.user_id);

  if (provider === "allawee") {
    const [user] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.allaweeCustomerId, customerId));
    return user?.id ?? null;
  }

  return null;
}

/**
 * Read one `provider_customers` row, tolerating the table not existing.
 *
 * ## Why the failure is swallowed
 *
 * `runSwervMigrations` creates this table and is deliberately non-fatal at boot,
 * on the reasoning that nothing currently routed depends on it. That reasoning
 * only holds if a failure to read it is survivable — and it was not: this query
 * runs BEFORE the legacy `users.allawee_customer_id` fallback, so a missing table
 * made `getProviderCustomerId` throw, which turned `POST /api/cards/create` into
 * `503 CARD_PREREGISTRATION_FAILED` for every card including Allawee's.
 *
 * Returning null instead means the caller falls through to the legacy column, so a
 * failed migration degrades to exactly the pre-change behaviour rather than taking
 * card issuance offline. The error is logged once per call so the cause is visible
 * rather than silent.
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
