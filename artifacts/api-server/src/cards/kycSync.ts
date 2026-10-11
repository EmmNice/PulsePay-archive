import { and, asc, eq, lte, sql } from "drizzle-orm";
import { db } from "../db";
import { users } from "@workspace/db";
import { decryptPii } from "../kyc";
import { describeDateOfBirthProblem, resolveDateOfBirth } from "../userDateOfBirth.js";
import { cardIssuerFor, cardIssuerName, cardIssuingConfigured, type CardCurrency } from "./issuer";
import { getProviderCustomer, saveProviderCustomer } from "../payment/providerCustomers";
import type { ProviderName } from "../payment/types/IPaymentProvider";
import type { CustomerDTO, VerifiedKycProfile } from "../payment/types/dtos";
import { UnsupportedOperationError } from "../payment/types/errors";
import { assertProviderUsable } from "../payment/config/providerEnvironment.js";

const KYC_SYNC_CURRENCY: CardCurrency = "USD";

export const SYNCABLE_TIERS: readonly number[] = [1, 2, 3];

export const FULL_KYC_TIER = 2;

const RETRY_BACKOFF_MINUTES = [1, 5, 15, 60, 240] as const;

const MAX_ATTEMPTS = 12;

// Keep a pass shorter than the scheduler lease even when every Swerv request reaches its
// timeout (including the one allowed auth retry). This queue creates external identities, so
// overlapping passes are not an acceptable way to increase throughput.
const BATCH_SIZE = 5;

function nextAttemptAt(attempts: number): Date {
  const idx = Math.min(attempts, RETRY_BACKOFF_MINUTES.length) - 1;
  const minutes = RETRY_BACKOFF_MINUTES[Math.max(0, idx)];
  return new Date(Date.now() + minutes * 60_000);
}

export async function enqueueCardKycSync(args: {
  userId: string;
  tier: number;
  provider?: ProviderName;
  reason?: string;
}): Promise<void> {
  try {
    if (!SYNCABLE_TIERS.includes(args.tier)) return;

    const provider = args.provider ?? cardIssuerName(KYC_SYNC_CURRENCY);

    const configured = cardIssuingConfigured(KYC_SYNC_CURRENCY);

    await db.execute(sql`
      INSERT INTO card_kyc_sync (user_id, provider, tier, status, next_attempt_at, operation, created_at, updated_at)
      VALUES (
        ${args.userId}, ${provider}, ${args.tier},
        ${configured ? "pending" : "skipped"},
        now(),
        ${args.reason ?? null},
        now(), now()
      )
      ON CONFLICT (user_id, provider, tier) DO NOTHING
    `);
  } catch (err) {
    console.error(
      `[CardKycSync] could not queue tier ${args.tier} for user ${args.userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function enqueueAllApprovedTiers(userId: string, reason?: string): Promise<void> {
  try {
    const [user] = await db
      .select({ kycTier: users.kycTier })
      .from(users)
      .where(eq(users.id, userId));
    if (!user) return;
    for (const tier of SYNCABLE_TIERS) {
      if (user.kycTier >= tier) {
        await enqueueCardKycSync({ userId, tier, reason });
      }
    }
  } catch (err) {
    console.error(
      `[CardKycSync] could not backfill tiers for user ${userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

type IssuerVerdict = {
  cardEligible?: boolean;
  status?: string | null;
};

async function refreshIssuerVerdict(
  userId: string,
  provider: ProviderName,
  customerId: string,
  currency: CardCurrency,
): Promise<IssuerVerdict | undefined> {
  try {
    const issuer = cardIssuerFor(currency);
    if (typeof issuer.getCustomer !== "function") return undefined;

    const customer = await issuer.getCustomer(customerId);
    const verdict = customer.cardEligible;

    await saveProviderCustomer({
      userId,
      provider,
      customerId,
      status: customer.status,
      tier: customer.providerTier ?? null,
      cardEligible: verdict ?? null,
    });

    console.log(
      `[CardKycSync] re-read ${provider} customer ${customerId} for user ${userId}: ` +
        `status ${customer.status}, cardEligible ${verdict ?? "unknown"}`,
    );
    return { cardEligible: verdict, status: customer.status };
  } catch (err) {
    console.warn(
      `[CardKycSync] could not re-read the issuer verdict for user ${userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

export async function retryCardKycNow(userId: string, reason?: string): Promise<void> {
  try {
    const result = await db.execute(sql`
      UPDATE card_kyc_sync
         SET next_attempt_at = now(),
             updated_at = now()
       WHERE user_id = ${userId}
         AND status IN ('pending', 'failed')
         AND next_attempt_at > now()
    `);
    const moved = (result as unknown as { rowCount?: number }).rowCount ?? 0;
    if (moved > 0) {
      console.log(
        `[CardKycSync] brought forward ${moved} waiting sync row(s) for user ${userId}` +
          `${reason ? ` (${reason})` : ""}`,
      );
    }
  } catch (err) {
    console.error(
      `[CardKycSync] could not bring forward syncs for user ${userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  await reviveSkippedCardKycSync(userId, reason);
}

const REVIVABLE_REFUSALS: readonly ProfileRefusal[] = [
  "tier_not_reached",
  "identity_not_verified",
  "identity_simulated",
  "missing_name",
  "missing_document",
  "missing_address",
];

export async function reviveSkippedCardKycSync(userId: string, reason?: string): Promise<number> {
  let revived = 0;
  try {
    const rows = await db.execute(sql`
      SELECT id, tier, provider, last_error
        FROM card_kyc_sync
       WHERE user_id = ${userId}
         AND status = 'skipped'
    `);
    const candidates = (rows as unknown as { rows?: Array<Record<string, unknown>> }).rows ?? [];

    for (const row of candidates) {
      const lastError = String(row.last_error ?? "");
      const refusal = REVIVABLE_REFUSALS.find((r) => lastError.startsWith(`${r}:`));
      const provider = String(row.provider ?? "");
      let configurationRecovered = false;
      if (provider === "swerv" && /\bswerv is not configured\b/i.test(lastError)) {
        try {
          assertProviderUsable("swerv");
          configurationRecovered = cardIssuingConfigured(KYC_SYNC_CURRENCY);
        } catch {
          configurationRecovered = false;
        }
      }
      if (!refusal && !configurationRecovered) continue;

      const tier = Number(row.tier);
      const built = await buildVerifiedProfile(userId, tier);
      if (!built.ok) continue;

      await db.execute(sql`
        UPDATE card_kyc_sync
           SET status = 'pending',
               attempts = 0,
               next_attempt_at = now(),
               last_error = NULL,
               updated_at = now()
         WHERE id = ${Number(row.id)}
           AND status = 'skipped'
      `);
      revived += 1;
      const recoveredBecause = refusal
        ? `"${refusal}" no longer holds`
        : "provider configuration is now usable";
      console.log(
        `[CardKycSync] revived tier ${tier} for user ${userId} — ${recoveredBecause}` +
          `${reason ? ` (${reason})` : ""}`,
      );
    }
  } catch (err) {
    console.error(
      `[CardKycSync] could not revive skipped syncs for user ${userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return revived;
}

export type ProfileRefusal =
  | "user_not_found"
  | "tier_not_reached"
  | "identity_not_verified"
  | "identity_simulated"
  | "missing_name"
  | "missing_document"
  | "missing_address";

export type ProfileResult =
  | { ok: true; profile: VerifiedKycProfile }
  | { ok: false; refusal: ProfileRefusal; detail: string };

export async function buildVerifiedProfile(
  userId: string,
  tier: number,
): Promise<ProfileResult> {
  const [user] = await db
    .select({
      kycTier: users.kycTier,
      bvnVerified: users.bvnVerified,
      ninVerified: users.ninVerified,
      identityStatus: users.identityStatus,
      firstName: users.firstName,
      lastName: users.lastName,
      middleName: users.middleName,
      email: users.email,
      phone: users.phone,
      dateOfBirth: users.dateOfBirth,
      dateOfBirthEncrypted: users.dateOfBirthEncrypted,
      gender: users.gender,
      placeOfBirth: users.placeOfBirth,
      bvnEncrypted: users.bvnEncrypted,
      ninEncrypted: users.ninEncrypted,
      kycIdType: users.kycIdType,
      kycIdNumberEncrypted: users.kycIdNumberEncrypted,
      streetAddress: users.streetAddress,
      city: users.city,
      state: users.state,
      lga: users.lga,
      postalCode: users.postalCode,
    })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) return { ok: false, refusal: "user_not_found", detail: `user ${userId} not found` };

  if ((user.kycTier ?? 0) < tier) {
    return {
      ok: false,
      refusal: "tier_not_reached",
      detail: `user is at tier ${user.kycTier ?? 0}, row is for tier ${tier}`,
    };
  }

  if (user.identityStatus === "SIMULATED") {
    return {
      ok: false,
      refusal: "identity_simulated",
      detail:
        "identityStatus is SIMULATED — the identity was never checked against the provider, " +
        "so it must not be presented to the card issuer as verified",
    };
  }

  if (!user.bvnVerified || user.identityStatus !== "VERIFIED") {
    return {
      ok: false,
      refusal: "identity_not_verified",
      detail: `bvnVerified=${user.bvnVerified} identityStatus=${user.identityStatus ?? "null"}`,
    };
  }

  const firstName = (user.firstName ?? "").trim();
  const lastName = (user.lastName ?? "").trim();
  if (!firstName || !lastName) {
    return { ok: false, refusal: "missing_name", detail: "first or last name is empty" };
  }

  const dobResolution = resolveDateOfBirth(user);
  if (dobResolution.status !== "resolved" && dobResolution.status !== "absent") {
    console.error(
      `[CardKycSync] ${describeDateOfBirthProblem(dobResolution, `buildVerifiedKycProfile(${userId})`)}`,
    );
  }

  const profile: VerifiedKycProfile = {
    tier,
    firstName,
    lastName,
    middleName: user.middleName?.trim() || undefined,
    email: (user.email ?? "").trim(),
    phone: (user.phone ?? "").trim(),
    dateOfBirth: dobResolution.status === "resolved" ? dobResolution.value : undefined,
    gender: user.gender ?? undefined,
    placeOfBirth: user.placeOfBirth ?? undefined,
    country: "NG",
  };

  if (user.bvnEncrypted) {
    try {
      profile.bvn = decryptPii(user.bvnEncrypted);
    } catch {
      console.error(`[CardKycSync] could not decrypt the BVN for user ${userId}`);
    }
  }

  if (tier >= FULL_KYC_TIER) {
    const idNumber = user.kycIdNumberEncrypted
      ? safeDecrypt(user.kycIdNumberEncrypted, userId, "kycIdNumber")
      : user.ninEncrypted
        ? safeDecrypt(user.ninEncrypted, userId, "nin")
        : undefined;

    if (!idNumber) {
      return {
        ok: false,
        refusal: "missing_document",
        detail: "tier 2 reached but no verified identity document is stored",
      };
    }
    profile.documentNumber = idNumber;
    profile.documentType = mapIdType(user.kycIdType, user.ninVerified);
  }

  const street = user.streetAddress?.trim();
  const city = user.city?.trim();
  const state = user.state?.trim();
  const postalCode = user.postalCode?.trim();
  if (street && city && state) {
    profile.address = {
      street,
      city,
      state,
      lga: user.lga?.trim() || undefined,
      country: "NG",
      postalCode: postalCode || undefined,
    };
  } else if (tier >= 3) {
    return {
      ok: false,
      refusal: "missing_address",
      detail:
        "tier 3 is address verification but no structured address is stored " +
        "(streetAddress/city/state) — only the derived free-text users.address",
    };
  }

  return { ok: true, profile };
}

function safeDecrypt(ciphertext: string, userId: string, label: string): string | undefined {
  try {
    return decryptPii(ciphertext);
  } catch {
    console.error(`[CardKycSync] could not decrypt ${label} for user ${userId}`);
    return undefined;
  }
}

function mapIdType(kycIdType: string | null, ninVerified: boolean): string | undefined {
  switch ((kycIdType ?? "").trim()) {
    case "1":
      return "NIN";
    case "2":
      return "DRIVERS_LICENSE";
    case "3":
      return "VOTERS_CARD";
    case "4":
      return "PASSPORT";
    default:
      return ninVerified ? "NIN" : undefined;
  }
}

export function describeProfileForLog(profile: VerifiedKycProfile): Record<string, unknown> {
  return {
    tier: profile.tier,
    hasName: !!(profile.firstName && profile.lastName),
    hasEmail: !!profile.email,
    hasPhone: !!profile.phone,
    hasDateOfBirth: !!profile.dateOfBirth,
    hasGender: !!profile.gender,
    hasBvn: !!profile.bvn,
    hasDocument: !!profile.documentNumber,
    documentType: profile.documentType,
    hasAddress: !!profile.address,
  };
}

export interface SyncStats {
  considered: number;
  synced: number;
  retried: number;
  abandoned: number;
  skipped: number;
  advanced: number;
}

export async function drainCardKycSync(): Promise<SyncStats> {
  const stats: SyncStats = {
    considered: 0,
    synced: 0,
    retried: 0,
    abandoned: 0,
    skipped: 0,
    advanced: 0,
  };

  let due: Array<Record<string, unknown>>;
  try {
    const result = await db.execute(sql`
      SELECT id, user_id, provider, tier, attempts
      FROM card_kyc_sync
      WHERE status IN ('pending', 'failed') AND next_attempt_at <= now()
      ORDER BY next_attempt_at ASC
      LIMIT ${BATCH_SIZE}
    `);
    due = normaliseRows(result);
  } catch (err) {
    console.error(
      `[CardKycSync] could not read the queue: ${err instanceof Error ? err.message : String(err)}`,
    );
    return stats;
  }

  stats.considered = due.length;

  for (const row of due) {
    const id = Number(row.id);
    const userId = String(row.user_id);
    const provider = String(row.provider) as ProviderName;
    const tier = Number(row.tier);
    const attempts = Number(row.attempts ?? 0);

    try {
      const outcome = await syncOne({ userId, provider, tier });
      if (outcome.kind === "synced") {
        await markSynced(id, outcome.operation);
        stats.synced += 1;
      } else if (outcome.kind === "advanced") {
        const abandoned = await markAdvanced(id, attempts, outcome.operation, outcome.detail);
        if (abandoned) stats.abandoned += 1;
        else stats.advanced += 1;
      } else if (outcome.kind === "skipped") {
        await markSkipped(id, outcome.detail);
        stats.skipped += 1;
      } else {
        const abandoned = await markFailed(id, attempts, outcome.detail);
        if (abandoned) stats.abandoned += 1;
        else stats.retried += 1;
      }
    } catch (err) {
      const abandoned = await markFailed(
        id,
        attempts,
        err instanceof Error ? err.message : String(err),
      ).catch(() => false);
      if (abandoned) stats.abandoned += 1;
      else stats.retried += 1;
    }
  }

  if (stats.considered > 0) {
    console.log(
      `[CardKycSync] considered=${stats.considered} synced=${stats.synced} ` +
        `advanced=${stats.advanced} retried=${stats.retried} ` +
        `abandoned=${stats.abandoned} skipped=${stats.skipped}`,
    );
  }
  return stats;
}

type SyncOutcome =
  | { kind: "synced"; operation: string }
  | { kind: "advanced"; operation: string; detail: string }
  | { kind: "skipped"; detail: string }
  | { kind: "failed"; detail: string };

async function syncOne(args: {
  userId: string;
  provider: ProviderName;
  tier: number;
}): Promise<SyncOutcome> {
  const { userId, provider, tier } = args;

  if (!cardIssuingConfigured(KYC_SYNC_CURRENCY)) {
    return { kind: "skipped", detail: `${provider} is not configured` };
  }

  const built = await buildVerifiedProfile(userId, tier);
  if (!built.ok) {
    return { kind: "skipped", detail: `${built.refusal}: ${built.detail}` };
  }

  const issuer = cardIssuerFor(KYC_SYNC_CURRENCY);
  const existing = await getProviderCustomer(userId, provider);

  let customer: CustomerDTO;
  let operation: string;
  let createdOnly = false;

  try {
    if (!existing?.customerId) {
      customer = await issuer.createCustomer({
        firstName: built.profile.firstName,
        lastName: built.profile.lastName,
        email: built.profile.email,
        bvn: built.profile.bvn ?? "",
        dateOfBirth: built.profile.dateOfBirth ?? "",
        phone: built.profile.phone,
      });
      operation = "create_customer";
      createdOnly = tier > 1;
    } else {
      customer = await issuer.submitCustomerKyc({
        customerId: existing.customerId,
        profile: built.profile,
      });
      operation = `submit_kyc_tier_${tier}`;
    }
  } catch (err) {
    if (err instanceof UnsupportedOperationError) {
      return { kind: "skipped", detail: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    if (/has been used by another customer/i.test(message)) {
      return {
        kind: "skipped",
        detail:
          `${message} — the identity on this profile is already registered to a different ` +
          `customer at ${provider}, so retrying cannot clear it. An operator must free or merge ` +
          `the duplicate registration before this customer can be verified.`,
      };
    }
    if (/field validation for '?Document'?/i.test(message) || /Tier\d+\.Document/i.test(message)) {
      return {
        kind: "skipped",
        detail:
          `${message} — ${provider} requires a verified identity document for this tier and ` +
          `PulsePay has none recorded for this customer. Retrying cannot add one: the document has ` +
          `to be verified first, and only then will this tier be re-queued.`,
      };
    }
    return { kind: "failed", detail: message };
  }

  await saveProviderCustomer({
    userId,
    provider,
    customerId: customer.customerId,
    syncedKycTier: createdOnly ? 1 : tier,
    status: customer.status,
    cardEligible: customer.cardEligible ?? null,
  });

  if (createdOnly) {
    console.log(
      `[CardKycSync] created the ${provider} customer for user ${userId} ` +
        `(${customer.customerId}); tier ${tier} KYC still to submit`,
    );
    return {
      kind: "advanced",
      operation,
      detail:
        `Customer created at ${provider}; only the tier-1 identity has been delivered. ` +
        `The tier ${tier} submission needs a second pass, now that a customer id exists.`,
    };
  }

  console.log(
    `[CardKycSync] ${operation} for user ${userId} at ${provider} ` +
      `(tier ${tier}, provider status ${customer.status})`,
  );
  return { kind: "synced", operation };
}

async function markSynced(id: number, operation: string): Promise<void> {
  await db.execute(sql`
    UPDATE card_kyc_sync
    SET status = 'synced', operation = ${operation}, synced_at = now(),
        last_error = NULL, updated_at = now()
    WHERE id = ${id}
  `);
}

async function markSkipped(id: number, detail: string): Promise<void> {
  await db.execute(sql`
    UPDATE card_kyc_sync
    SET status = 'skipped', last_error = ${detail.slice(0, 500)}, updated_at = now()
    WHERE id = ${id}
  `);
}

async function markAdvanced(
  id: number,
  attemptsBefore: number,
  operation: string,
  detail: string,
): Promise<boolean> {
  const attempts = attemptsBefore + 1;
  const abandon = attempts >= MAX_ATTEMPTS;

  await db.execute(sql`
    UPDATE card_kyc_sync
    SET status = ${abandon ? "abandoned" : "pending"},
        attempts = ${attempts},
        operation = ${operation},
        next_attempt_at = ${abandon ? new Date(Date.now() + 24 * 3600_000) : sql`now()`},
        last_error = ${detail.slice(0, 500)},
        updated_at = now()
    WHERE id = ${id}
  `);

  if (abandon) {
    console.error(
      `[CardKycSync] row ${id} abandoned after ${attempts} passes that each created a customer ` +
        `without ever delivering the tier — needs review: ${detail.slice(0, 200)}`,
    );
  }
  return abandon;
}

async function markFailed(id: number, attemptsBefore: number, detail: string): Promise<boolean> {
  const attempts = attemptsBefore + 1;
  const abandon = attempts >= MAX_ATTEMPTS;

  await db.execute(sql`
    UPDATE card_kyc_sync
    SET status = ${abandon ? "abandoned" : "failed"},
        attempts = ${attempts},
        next_attempt_at = ${abandon ? new Date(Date.now() + 24 * 3600_000) : nextAttemptAt(attempts)},
        last_error = ${detail.slice(0, 500)},
        updated_at = now()
    WHERE id = ${id}
  `);

  if (abandon) {
    console.error(
      `[CardKycSync] row ${id} abandoned after ${attempts} attempts — needs review: ${detail.slice(0, 200)}`,
    );
  }
  return abandon;
}

export interface CardKycSyncRow {
  tier: number;
  provider: string;
  status: string;
  attempts: number;
  lastError: string | null;
  syncedAt: Date | null;
}

export async function cardKycSyncRowsFor(userId: string): Promise<CardKycSyncRow[]> {
  try {
    const result = await db.execute(sql`
      SELECT tier, provider, status, attempts, last_error, synced_at
      FROM card_kyc_sync
      WHERE user_id = ${userId}
      ORDER BY tier DESC
    `);
    return normaliseRows(result).map((r) => ({
      tier: Number(r.tier),
      provider: String(r.provider),
      status: String(r.status),
      attempts: Number(r.attempts ?? 0),
      lastError: r.last_error === null || r.last_error === undefined ? null : String(r.last_error),
      syncedAt: r.synced_at ? new Date(String(r.synced_at)) : null,
    }));
  } catch (err) {
    console.error(
      `[CardKycSync] could not read sync rows for ${userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

function normaliseRows(result: unknown): Array<Record<string, unknown>> {
  if (!result) return [];
  const rows = Array.isArray(result)
    ? result
    : Array.isArray((result as { rows?: unknown[] }).rows)
      ? (result as { rows: unknown[] }).rows
      : [];
  return rows.filter((r): r is Record<string, unknown> => !!r && typeof r === "object");
}

export async function missingCardDetails(userId: string): Promise<string[]> {
  const [u] = await db
    .select({
      streetAddress: users.streetAddress,
      city: users.city,
      state: users.state,
      postalCode: users.postalCode,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!u) return [];
  const missing: string[] = [];
  if (!u.streetAddress?.trim()) missing.push("street");
  if (!u.city?.trim()) missing.push("city");
  if (!u.state?.trim()) missing.push("state");
  if (!u.postalCode?.trim()) missing.push("postalCode");
  return missing;
}

function issuerHasReachedVerdict(status: string | null | undefined): boolean {
  const trimmed = (status ?? "").trim();
  return trimmed !== "" && !/^pending$/i.test(trimmed);
}

const ISSUER_REJECTED = {
  eligible: false as const,
  code: "ISSUER_KYC_REJECTED" as const,
  message:
    "Your card verification could not be completed. Please contact support@pulsepay.com.ng " +
    "and we'll help you sort it out.",
};

export type CardEligibilityCode =
  | "ELIGIBLE"
  | "KYC_TIER_REQUIRED"
  | "ISSUER_CUSTOMER_MISSING"
  | "ISSUER_KYC_PENDING"
  | "ISSUER_KYC_REJECTED"
  | "ISSUER_NOT_CONFIGURED"
  | "CARD_DETAILS_REQUIRED";

export interface CardEligibility {
  eligible: boolean;
  code: CardEligibilityCode;
  message: string;
  kycTier: number;
  requiredTier: number;
  syncedKycTier: number | null;
  missingDetails?: string[];
}

export async function cardEligibilityFor(
  userId: string,
  currency: CardCurrency = KYC_SYNC_CURRENCY,
): Promise<CardEligibility> {
  const [user] = await db
    .select({ kycTier: users.kycTier })
    .from(users)
    .where(eq(users.id, userId));

  const kycTier = user?.kycTier ?? 0;
  const requiredTier = FULL_KYC_TIER;

  const base = { kycTier, requiredTier, syncedKycTier: null as number | null };

  if (kycTier < requiredTier) {
    return {
      ...base,
      eligible: false,
      code: "KYC_TIER_REQUIRED",
      message:
        `Complete your identity verification to create a ${currency} card. ` +
        "We need a verified government ID before your card can be issued.",
    };
  }

  if (!cardIssuingConfigured(currency)) {
    return {
      ...base,
      eligible: false,
      code: "ISSUER_NOT_CONFIGURED",
      message: `${currency} cards are temporarily unavailable. Please try again later.`,
    };
  }

  const details = await missingCardDetails(userId);
  if (details.length) {
    return {
      ...base,
      eligible: false,
      code: "CARD_DETAILS_REQUIRED",
      missingDetails: details,
      message:
        details.length === 1 && details[0] === "postalCode"
          ? `We need your postcode before we can issue your ${currency} card. Our card issuer ` +
            "requires it — add it on your profile and you can create your card straight away."
          : `We need a few more details on your profile before we can issue your ${currency} card. ` +
            "Add them and you can create your card straight away.",
    };
  }

  const provider = cardIssuerName(currency);
  const record = await getProviderCustomer(userId, provider);

  if (!record?.customerId) {
    void enqueueAllApprovedTiers(userId, "eligibility_check_self_heal").catch(() => {});
    void reviveSkippedCardKycSync(userId, "eligibility_check_self_heal").catch(() => {});
    return {
      ...base,
      eligible: false,
      code: "ISSUER_CUSTOMER_MISSING",
      message:
        "We're setting up your card profile now. This usually takes a couple of minutes — " +
        "check back shortly and you'll be able to create your card.",
    };
  }

  const withSynced = { ...base, syncedKycTier: record.syncedKycTier };
  const tierDelivered = (record.syncedKycTier ?? 0) >= requiredTier;

  // A Tier-1 customer can truthfully be ineligible while their Tier-2 document is still queued.
  // Treat provider rejection as final only after the required tier was actually delivered.
  if (tierDelivered && record.cardEligible === false && issuerHasReachedVerdict(record.status)) {
    return { ...withSynced, ...ISSUER_REJECTED };
  }

  if (record.cardEligible !== true || !tierDelivered) {
    if (tierDelivered) {
      const refreshed = await refreshIssuerVerdict(userId, provider, record.customerId, currency);
      if (refreshed?.cardEligible === true) {
        return { ...withSynced, eligible: true, code: "ELIGIBLE", message: "Eligible." };
      }
      if (refreshed?.cardEligible === false && issuerHasReachedVerdict(refreshed.status)) {
        return { ...withSynced, ...ISSUER_REJECTED };
      }
    }

    void retryCardKycNow(userId).catch(() => {});
    return {
      ...withSynced,
      eligible: false,
      code: "ISSUER_KYC_PENDING",
      message:
        `We're still verifying your details. You'll be able to create your ${currency} card as ` +
        `soon as that's done — there's nothing else for you to do.`,
    };
  }

  return { ...withSynced, eligible: true, code: "ELIGIBLE", message: "Eligible." };
}
