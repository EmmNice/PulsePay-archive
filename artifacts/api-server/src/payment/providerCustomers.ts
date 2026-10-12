import { eq, sql } from "drizzle-orm";
import { users } from "@workspace/db";
import type { ProviderName } from "./types/IPaymentProvider.js";

async function database() {
  const { db } = await import("../db.js");
  return db;
}

export interface ProviderCustomerRecord {
  userId: string;
  provider: ProviderName;
  customerId: string;
  status: string | null;
  tier: string | null;
  syncedKycTier: number | null;
  cardEligible: boolean | null;
}

export async function getProviderCustomerId(
  userId: string,
  provider: ProviderName,
): Promise<string | null> {
  const db = await database();
  const row = await readMappingRow(db, userId, provider);
  return row?.provider_customer_id ? String(row.provider_customer_id) : null;
}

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

export async function saveProviderCustomer(args: {
  userId: string;
  provider: ProviderName;
  customerId: string;
  status?: string | null;
  tier?: string | null;
  syncedKycTier?: number | null;
  cardEligible?: boolean | null;
}): Promise<void> {
  const db = await database();
  const { userId, provider, customerId } = args;
  const status = args.status ?? null;
  const tier = args.tier ?? null;
  const syncedKycTier = args.syncedKycTier ?? null;
  const cardEligible = args.cardEligible ?? null;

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

export async function isProviderCustomerAvailableForAdoption(
  userId: string,
  provider: ProviderName,
  customerId: string,
): Promise<boolean> {
  const db = await database();
  try {
    const rows = await db.execute(sql`
      SELECT user_id
      FROM provider_customers
      WHERE provider = ${provider} AND provider_customer_id = ${customerId}
      LIMIT 2
    `);
    const owners = normaliseRows(rows).map((row) => String(row.user_id ?? "")).filter(Boolean);
    return owners.length === 0 || (owners.length === 1 && owners[0] === userId);
  } catch {
    // Adoption is a recovery path. If ownership cannot be proven locally, do not attach the
    // provider identity to another account.
    return false;
  }
}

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

function firstRow(result: unknown): Record<string, unknown> | null {
  return normaliseRows(result)[0] ?? null;
}

function normaliseRows(result: unknown): Array<Record<string, unknown>> {
  if (!result) return [];
  const rows = Array.isArray(result)
    ? result
    : Array.isArray((result as { rows?: unknown[] }).rows)
      ? (result as { rows: unknown[] }).rows
      : [];
  return rows.filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
}
