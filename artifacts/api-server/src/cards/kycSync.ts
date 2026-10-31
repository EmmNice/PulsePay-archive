import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "../db";
import { users } from "@workspace/db";
import { decryptPii } from "../kyc";
import { describeDateOfBirthProblem, resolveDateOfBirth } from "../userDateOfBirth.js";
import { cardIssuerFor, cardIssuerName, cardIssuingConfigured, type CardCurrency } from "./issuer";
import { getProviderCustomer, isProviderCustomerAvailableForAdoption, saveProviderCustomer } from "../payment/providerCustomers";
import type { ProviderName } from "../payment/types/IPaymentProvider";
import type { CustomerDTO, VerifiedKycProfile } from "../payment/types/dtos";
import { UnsupportedOperationError } from "../payment/types/errors";
import { assertProviderUsable } from "../payment/config/providerEnvironment.js";
import { parseSwervTier } from "../payment/adapters/SwervAdapter.js";
import { usdDocumentLinks, usdDocumentsFor } from "./usdDocuments.js";

const KYC_SYNC_CURRENCY: CardCurrency = "USD";

export const SYNCABLE_TIERS: readonly number[] = [1, 2, 3];

export const FULL_KYC_TIER = 2;

const RETRY_BACKOFF_MINUTES = [1, 5, 15, 60, 240] as const;

const MAX_ATTEMPTS = 12;
export const KYC_VERDICT_REVIEW_AFTER_MS = 24 * 60 * 60_000;

// Keep a pass shorter than the scheduler lease even when every Swerv request reaches its
// timeout (including the one allowed auth retry). This queue creates external identities, so
// overlapping passes are not an acceptable way to increase throughput.
const BATCH_SIZE = 5;

function nextAttemptAt(attempts: number): Date {
  const idx = Math.min(attempts, RETRY_BACKOFF_MINUTES.length) - 1;
  const minutes = RETRY_BACKOFF_MINUTES[Math.max(0, idx)];
  return new Date(Date.now() + minutes * 60_000);
}

type SqlExecutor = { execute(query: unknown): Promise<unknown> };

/** Transaction-aware enqueue used at identity-promotion commit boundaries. Never swallows failure. */
export async function enqueueCardKycSyncStrict(
  executor: SqlExecutor,
  args: { userId: string; tier: number; provider?: ProviderName; reason?: string },
): Promise<void> {
  if (!SYNCABLE_TIERS.includes(args.tier)) {
    throw new Error(`Unsupported card KYC tier ${args.tier}`);
  }
  const provider = args.provider ?? cardIssuerName(KYC_SYNC_CURRENCY);
  const configured = cardIssuingConfigured(KYC_SYNC_CURRENCY);
  await executor.execute(sql`
    INSERT INTO card_kyc_sync (user_id, provider, tier, status, next_attempt_at, operation, created_at, updated_at)
    VALUES (${args.userId}, ${provider}, ${args.tier}, ${configured ? "pending" : "skipped"}, now(), ${args.reason ?? null}, now(), now())
    ON CONFLICT (user_id, provider, tier) DO NOTHING
  `);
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
    // Best-effort callers retain the old insert-only behavior: they must never pull a failed
    // worker row ahead of its persisted backoff. Promotion call sites use the strict helper.
    await db.execute(sql`
      INSERT INTO card_kyc_sync (user_id, provider, tier, status, next_attempt_at, operation, created_at, updated_at)
      VALUES (${args.userId},${provider},${args.tier},${configured ? "pending" : "skipped"},now(),${args.reason ?? null},now(),now())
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

/*
 * Repair for customers registered before the tier fix.
 *
 * Registration used to send KYC as tier "1", which Swerv rejects ("Invalid kyc tier: 1"). The
 * customer record was created, the error was only logged, and the sync row was marked synced, so
 * those customers sit at Swerv as PENDING with no identity on file and nothing retries them.
 * This puts them back in the queue as an unfinished KYC on the existing record (never a second
 * create). Safe to run on every start: a row it has reset is no longer "synced", and a customer
 * whose KYC lands is no longer PENDING.
 */
export async function requeueRejectedBasicKyc(): Promise<number> {
  const result = await db.execute(sql`
    WITH stuck AS (
      UPDATE provider_customers
         SET synced_kyc_tier = 0, updated_at = now()
       WHERE provider = 'swerv'
         AND upper(coalesce(status, '')) = 'PENDING'
         AND coalesce(tier, '') = ''
         AND synced_kyc_tier = 1
         AND EXISTS (SELECT 1 FROM card_kyc_sync s
                      WHERE s.user_id = provider_customers.user_id AND s.provider = 'swerv'
                        AND s.tier = 1 AND s.status = 'synced' AND s.operation = 'create_customer')
      RETURNING user_id
    )
    UPDATE card_kyc_sync
       SET status = 'pending', attempts = 0, next_attempt_at = now(), synced_at = NULL,
           operation = 'requeue_rejected_basic_kyc',
           last_error = 'requeued: registration KYC was rejected by the issuer (tier "1")',
           updated_at = now()
     WHERE provider = 'swerv' AND tier = 1 AND status = 'synced'
       AND user_id IN (SELECT user_id FROM stuck)
    RETURNING user_id
  `);
  const n = ((result as any)?.rows ?? []).length;
  if (n > 0) console.warn(`[CardKycSync] requeued ${n} customer(s) whose registration KYC the issuer had rejected`);
  return n;
}

export async function retryCardKycNow(userId: string, reason?: string): Promise<void> {
  try {
    const result = await db.execute(sql`
      UPDATE card_kyc_sync
         SET next_attempt_at = now(),
             updated_at = now()
       WHERE user_id = ${userId}
         AND status = 'pending'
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

/**
 * Send FULL KYC again after the customer adds the USD documents. The tier-2 row may already be
 * synced (the naira card took tier ONE), so it is reset to pending and the drain resubmits it with
 * the document links now in the profile.
 */
export async function resubmitFullKycForUsd(userId: string): Promise<void> {
  const provider = cardIssuerName(KYC_SYNC_CURRENCY);
  const result = await db.execute(sql`
    UPDATE card_kyc_sync
       SET status = 'pending', attempts = 0, next_attempt_at = now(), operation = 'usd_documents_submitted',
           provider_call_started_at = NULL, provider_accepted_at = NULL, review_after = NULL,
           last_error = NULL, claim_token = NULL, lease_expires_at = NULL, updated_at = now()
     WHERE user_id = ${userId} AND provider = ${provider} AND tier = ${FULL_KYC_TIER}
       AND status <> 'processing'
  `);
  const moved = (result as unknown as { rowCount?: number }).rowCount ?? 0;
  if (moved === 0) await enqueueCardKycSync({ userId, tier: FULL_KYC_TIER, reason: "usd_documents_submitted" });
  console.log(`[CardKycSync] FULL KYC requeued for user ${userId} after USD documents were added`);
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
      SELECT id, tier, provider, operation, last_error
        FROM card_kyc_sync
       WHERE user_id = ${userId}
         AND status = 'skipped'
    `);
    const candidates = (rows as unknown as { rows?: Array<Record<string, unknown>> }).rows ?? [];

    for (const row of candidates) {
      const lastError = String(row.last_error ?? "");
      const refusal = REVIVABLE_REFUSALS.find((r) => lastError.startsWith(`${r}:`));
      const provider = String(row.provider ?? "") as ProviderName;
      const configurationSkip =
        (row.operation === "verified_tier_backfill" && !lastError)
        || lastError.toLowerCase().includes(`${provider.toLowerCase()} is not configured`);
      let configurationRecovered = false;
      if (configurationSkip && provider === cardIssuerName(KYC_SYNC_CURRENCY)) {
        try {
          assertProviderUsable(provider as Parameters<typeof assertProviderUsable>[0]);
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

export async function reviveAbandonedAuthenticationFailures(
  userId: string,
  provider: ProviderName = cardIssuerName(KYC_SYNC_CURRENCY),
): Promise<number> {
  try {
    if (!cardIssuingConfigured(KYC_SYNC_CURRENCY) || provider !== cardIssuerName(KYC_SYNC_CURRENCY)) {
      return 0;
    }
    assertProviderUsable(provider as Parameters<typeof assertProviderUsable>[0]);

    // Authentication failures happen before Swerv accepts POST /customers, but an error can
    // mention credentials and still contain a timeout/5xx/collision/validation signal. Those
    // mixed outcomes remain terminal. The operation marker makes this a one-shot recovery, and
    // durable call fences exclude every request that may have reached customer creation.
    const candidateResult = await db.execute(sql`
      SELECT q.id
        FROM card_kyc_sync q
        JOIN users u ON u.id=q.user_id
       WHERE q.user_id=${userId}
         AND q.provider=${provider}
         AND q.status='abandoned'
         AND q.operation IS DISTINCT FROM 'revived_create_customer_auth'
         AND q.customer_create_started_at IS NULL
         AND q.customer_create_accepted_at IS NULL
         AND q.last_error ~* 'createcustomer.*(auth|unauthori[sz]ed|credential|http[[:space:]]*40[13]|(^|[^0-9])40[13]([^0-9]|$))'
         AND q.last_error !~* '(timeout|timed out|aborted|outcome unknown|rate limit|(^|[^0-9])429([^0-9]|$)|already exist|duplicate|used by another|(^|[^0-9])409([^0-9]|$)|validation|invalid|(^|[^0-9])(400|422)([^0-9]|$)|required|unavailable|could not reach|(^|[^0-9])50[0-9]([^0-9]|$))'
         AND u.kyc_tier>=q.tier
         AND u.bvn_verified IS TRUE
         AND u.identity_status='VERIFIED'
       LIMIT 3
    `);
    if (normaliseRows(candidateResult).length === 0) return 0;

    // Presence of credential strings is not proof they recovered. Require a real, read-only
    // authentication handshake in this process before resetting the durable retry budget.
    const issuer = cardIssuerFor(KYC_SYNC_CURRENCY) as ReturnType<typeof cardIssuerFor> & {
      verifyAuthentication?: () => Promise<void>;
    };
    if (typeof issuer.verifyAuthentication !== "function") return 0;
    await issuer.verifyAuthentication();

    const result = await db.execute(sql`
      UPDATE card_kyc_sync q
         SET status='pending', attempts=0, next_attempt_at=now(), last_error=NULL,
             operation='revived_create_customer_auth', updated_at=now()
        FROM users u
       WHERE q.user_id=u.id
         AND q.user_id=${userId}
         AND q.provider=${provider}
         AND q.status='abandoned'
         AND q.operation IS DISTINCT FROM 'revived_create_customer_auth'
         AND q.customer_create_started_at IS NULL
         AND q.customer_create_accepted_at IS NULL
         AND q.last_error ~* 'createcustomer.*(auth|unauthori[sz]ed|credential|http[[:space:]]*40[13]|(^|[^0-9])40[13]([^0-9]|$))'
         AND q.last_error !~* '(timeout|timed out|aborted|outcome unknown|rate limit|(^|[^0-9])429([^0-9]|$)|already exist|duplicate|used by another|(^|[^0-9])409([^0-9]|$)|validation|invalid|(^|[^0-9])(400|422)([^0-9]|$)|required|unavailable|could not reach|(^|[^0-9])50[0-9]([^0-9]|$))'
         AND u.kyc_tier>=q.tier
         AND u.bvn_verified IS TRUE
         AND u.identity_status='VERIFIED'
      RETURNING q.id
    `);
    const revived = normaliseRows(result).length;
    if (revived > 0) {
      console.warn(
        `[CardKycSync] revived ${revived} exhausted create-customer authentication row(s) ` +
          `for user ${userId} after a successful provider authentication probe`,
      );
    }
    return revived;
  } catch (err) {
    console.error(
      `[CardKycSync] exhausted authentication work remains terminal for user ${userId}; ` +
        `provider authentication probe failed (${err instanceof Error ? err.name : "unknown error"})`,
    );
    return 0;
  }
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
    // With the ID photo and passport photograph on file, Swerv gets FULL KYC (needed for USD).
    const usdDocs = await usdDocumentsFor(userId);
    if (usdDocs) Object.assign(profile, usdDocumentLinks(userId, usdDocs));
  }

  const street = user.streetAddress?.trim();
  // The local government area stands in for a city the customer left blank: it is required and
  // validated at onboarding, and Swerv rejects KYC without a city.
  const city = user.city?.trim() || user.lga?.trim();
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
  const stats: SyncStats = { considered: 0, synced: 0, retried: 0, abandoned: 0, skipped: 0, advanced: 0 };
  const claimToken = randomUUID();
  let due: Array<Record<string, unknown>> = [];
  try {
    const result = await db.execute(sql`
      WITH candidates AS (
        SELECT id
          FROM card_kyc_sync
         WHERE ((status IN ('pending','failed','awaiting_verdict') AND next_attempt_at <= now())
             OR (status = 'processing' AND lease_expires_at <= now()))
         ORDER BY next_attempt_at ASC, user_id ASC, tier ASC
         FOR UPDATE SKIP LOCKED
         LIMIT ${BATCH_SIZE}
      )
      UPDATE card_kyc_sync q
         SET status = 'processing', claim_token = ${claimToken}::uuid,
             lease_expires_at = now() + interval '10 minutes', updated_at = now()
        FROM candidates c
       WHERE q.id = c.id
      RETURNING q.id, q.user_id, q.provider, q.tier, q.attempts,
                q.provider_call_started_at, q.provider_accepted_at,
                q.customer_create_started_at, q.customer_create_accepted_at,
                q.review_after
    `);
    due = normaliseRows(result);
  } catch (err) {
    console.error(`[CardKycSync] could not claim queue rows: ${err instanceof Error ? err.message : String(err)}`);
    return stats;
  }

  stats.considered = due.length;
  for (const row of due) {
    const id = Number(row.id);
    const args = {
      userId: String(row.user_id),
      provider: String(row.provider) as ProviderName,
      tier: Number(row.tier),
    };
    const attempts = Number(row.attempts ?? 0);
    try {
      if (row.customer_create_started_at && !row.customer_create_accepted_at) {
        const mapping = await getProviderCustomer(args.userId, args.provider);
        if (!mapping?.customerId) {
          // A non-idempotent provider create may already have succeeded. With no provider ID
          // to read back safely, resubmission could create a second identity, so stop here.
          await markClaimedNeedsReview(id, claimToken, "create_customer outcome is uncertain after provider call; local mapping is absent and the call was not resubmitted");
          stats.skipped++;
          continue;
        }
        await db.execute(sql`
          UPDATE card_kyc_sync SET customer_create_accepted_at=COALESCE(customer_create_accepted_at,now()),updated_at=now()
           WHERE id=${id} AND status='processing' AND claim_token=${claimToken}::uuid
        `);
        if (args.tier > 1) {
          await markClaimedAdvanced(id, claimToken, attempts, "create_customer_recovered", "customer mapping was already durable; FULL KYC will run on the next claimed pass");
          stats.advanced++;
        } else {
          await markClaimedSynced(id, claimToken, "create_customer_recovered");
          stats.synced++;
        }
        continue;
      }
      if (row.provider_call_started_at || row.provider_accepted_at) {
        const reviewExpired = attempts >= MAX_ATTEMPTS
          || (!!row.review_after && new Date(String(row.review_after)).getTime() <= Date.now());
        if (reviewExpired) {
          await markClaimedNeedsReview(id, claimToken, "issuer KYC verdict was not resolved within the bounded review window");
          stats.skipped++;
          continue;
        }
        const verdict = await pollVerdict(args);
        if (verdict.kind === "synced") {
          await markClaimedSynced(id, claimToken, verdict.operation);
          stats.synced++;
        } else if (verdict.kind === "needs_review") {
          await markClaimedNeedsReview(id, claimToken, verdict.detail);
          stats.skipped++;
        } else {
          await markClaimedAwaiting(id, claimToken, attempts, verdict.detail);
          stats.retried++;
        }
        continue;
      }

      const outcome = await syncOne(
        args,
        async () => {
          const fenced = normaliseRows(await db.execute(sql`
            UPDATE card_kyc_sync
               SET provider_call_started_at=COALESCE(provider_call_started_at,now()),
                   review_after=COALESCE(review_after,${new Date(Date.now() + KYC_VERDICT_REVIEW_AFTER_MS)}),
                   lease_expires_at=now()+interval '10 minutes',updated_at=now()
             WHERE id=${id} AND status='processing' AND claim_token=${claimToken}::uuid
            RETURNING id
          `));
          if (fenced.length === 0) throw new Error("STALE_KYC_CLAIM_BEFORE_PROVIDER_CALL");
        },
        async () => {
          const accepted = normaliseRows(await db.execute(sql`
            UPDATE card_kyc_sync SET provider_accepted_at=COALESCE(provider_accepted_at,now()),updated_at=now()
             WHERE id=${id} AND status='processing' AND claim_token=${claimToken}::uuid
            RETURNING id
          `));
          if (accepted.length === 0) {
            // The call may have succeeded, so this is deliberately handled as ambiguity by
            // the outer worker; never submit it again merely because the claim moved.
            throw new Error("STALE_KYC_CLAIM_AFTER_PROVIDER_ACCEPTANCE");
          }
        },
        async () => {
          const fenced = normaliseRows(await db.execute(sql`
            UPDATE card_kyc_sync
               SET customer_create_started_at=COALESCE(customer_create_started_at,now()),
                   operation='create_customer',review_after=COALESCE(review_after,${new Date(Date.now() + KYC_VERDICT_REVIEW_AFTER_MS)}),
                   lease_expires_at=now()+interval '10 minutes',updated_at=now()
             WHERE id=${id} AND status='processing' AND claim_token=${claimToken}::uuid
            RETURNING id
          `));
          if (fenced.length === 0) throw new Error("STALE_CUSTOMER_CREATE_CLAIM_BEFORE_PROVIDER_CALL");
        },
        async () => {
          const accepted = normaliseRows(await db.execute(sql`
            UPDATE card_kyc_sync SET customer_create_accepted_at=COALESCE(customer_create_accepted_at,now()),updated_at=now()
             WHERE id=${id} AND status='processing' AND claim_token=${claimToken}::uuid
            RETURNING id
          `));
          if (accepted.length === 0) throw new Error("STALE_CUSTOMER_CREATE_CLAIM_AFTER_MAPPING");
        },
      );
      if (outcome.kind === "synced") {
        await markClaimedSynced(id, claimToken, outcome.operation);
        stats.synced++;
      } else if (outcome.kind === "awaiting_verdict") {
        await markClaimedAwaiting(id, claimToken, attempts, outcome.detail);
        stats.retried++;
      } else if (outcome.kind === "advanced") {
        await markClaimedAdvanced(id, claimToken, attempts, outcome.operation, outcome.detail);
        stats.advanced++;
      } else if (outcome.kind === "skipped") {
        await markClaimedSkipped(id, claimToken, outcome.detail);
        stats.skipped++;
      } else {
        const abandoned = await markClaimedFailed(id, claimToken, attempts, outcome.detail);
        if (abandoned) stats.abandoned++; else stats.retried++;
      }
    } catch (err) {
      const abandoned = await markClaimedFailed(id, claimToken, attempts, err instanceof Error ? err.message : String(err)).catch(() => false);
      if (abandoned) stats.abandoned++; else stats.retried++;
    }
  }
  return stats;
}

type SyncOutcome =
  | { kind: "synced"; operation: string }
  | { kind: "awaiting_verdict"; operation: string; detail: string }
  | { kind: "advanced"; operation: string; detail: string }
  | { kind: "skipped"; detail: string }
  | { kind: "failed"; detail: string };

type VerdictOutcome =
  | { kind: "synced"; operation: string }
  | { kind: "awaiting"; detail: string }
  | { kind: "needs_review"; detail: string };

async function pollVerdict(args: { userId: string; provider: ProviderName; tier: number }): Promise<VerdictOutcome> {
  const existing = await getProviderCustomer(args.userId, args.provider);
  if (!existing?.customerId) return { kind: "awaiting", detail: "provider customer mapping is temporarily unavailable" };
  const customer = await cardIssuerFor(KYC_SYNC_CURRENCY).getCustomer(existing.customerId);
  await saveProviderCustomer({
    userId: args.userId, provider: args.provider, customerId: customer.customerId,
    syncedKycTier: args.tier, status: customer.status, tier: customer.providerTier ?? null,
    cardEligible: customer.cardEligible ?? null,
  });
  if (customer.cardEligible === true) return { kind: "synced", operation: `poll_kyc_tier_${args.tier}` };
  if (customer.cardEligible === false && issuerHasReachedVerdict(customer.status)) {
    return { kind: "needs_review", detail: `issuer terminal KYC status: ${customer.status}` };
  }
  return { kind: "awaiting", detail: `issuer verdict pending (status ${customer.status || "unknown"})` };
}

async function syncOne(
  args: { userId: string; provider: ProviderName; tier: number },
  markProviderCallStarted?: () => Promise<void>,
  markProviderAccepted?: () => Promise<void>,
  markCustomerCreateStarted?: () => Promise<void>,
  markCustomerMappingAccepted?: () => Promise<void>,
): Promise<SyncOutcome> {
  const { userId, provider, tier } = args;
  if (!cardIssuingConfigured(KYC_SYNC_CURRENCY)) return { kind: "skipped", detail: `${provider} is not configured` };
  const built = await buildVerifiedProfile(userId, tier);
  if (!built.ok) return { kind: "skipped", detail: `${built.refusal}: ${built.detail}` };
  // Swerv's lowest tier needs the full address too, so nothing is registered without it. The
  // refusal is revived when the customer adds the missing detail (retryCardKycNow).
  if (!built.profile.address?.postalCode) {
    return { kind: "skipped", detail: "missing_address: Swerv KYC requires street, city, state and postalCode" };
  }
  if (!/^\d{11}$/.test(built.profile.bvn ?? "")) {
    return { kind: "skipped", detail: "identity_not_verified: no readable BVN on file to send to the card issuer" };
  }
  if (!built.profile.email) {
    return { kind: "skipped", detail: "missing_name: no email on file to register with the card issuer" };
  }

  const issuer = cardIssuerFor(KYC_SYNC_CURRENCY);
  const existing = await getProviderCustomer(userId, provider);
  try {
    if (!existing?.customerId) {
      // Fence before the external create. If this call times out or the process dies after
      // provider acceptance, lease recovery goes to review unless a durable mapping exists.
      await markCustomerCreateStarted?.();
      const customer = await issuer.createCustomer({
        firstName: built.profile.firstName, lastName: built.profile.lastName,
        email: built.profile.email, bvn: built.profile.bvn ?? "",
        dateOfBirth: built.profile.dateOfBirth ?? "", phone: built.profile.phone,
        address: {
          street: built.profile.address.street,
          city: built.profile.address.city,
          state: built.profile.address.state,
          postalCode: built.profile.address.postalCode,
        },
      });
      // The record exists either way. Only a KYC Swerv accepted counts as tier 1 delivered.
      await saveProviderCustomer({ userId, provider, customerId: customer.customerId, syncedKycTier: customer.kycError ? 0 : 1, status: customer.status, tier: customer.providerTier ?? null, cardEligible: customer.cardEligible ?? null });
      await markCustomerMappingAccepted?.();
      if (customer.kycError) {
        // Another Swerv customer already holds this BVN or phone. Retrying cannot fix that, so it
        // waits for an operator, the same as a collision on create.
        if (isDefinitiveIdentityCollision(customer.kycError)) {
          return {
            kind: "skipped",
            detail:
              `identity_collision: customer created but KYC was rejected (${customer.kycError}); ` +
              "an operator must free or merge the issuer customer before retrying",
          };
        }
        // Retried as a KYC submission on the existing customer, never a second create.
        return { kind: "failed", detail: `customer created but KYC was rejected: ${customer.kycError}` };
      }
      if (tier > 1) return { kind: "advanced", operation: "create_customer", detail: `customer created; tier ${tier} FULL KYC is queued for the next claimed pass` };
      return { kind: "synced", operation: "create_customer" };
    }

    const submitOnly = (issuer as typeof issuer & {
      submitCustomerKycOnly?: (params: { customerId: string; profile: VerifiedKycProfile }) => Promise<void>;
    }).submitCustomerKycOnly;
    if (submitOnly && tier >= FULL_KYC_TIER) {
      // Persist that the non-idempotent call is about to start. A crash or timeout after
      // this point is ambiguous, so recovery polls and never blindly re-submits.
      await markProviderCallStarted?.();
      await submitOnly.call(issuer, { customerId: existing.customerId, profile: built.profile });
      // This distinct marker means the provider call returned acceptance.
      await markProviderAccepted?.();
      await saveProviderCustomer({ userId, provider, customerId: existing.customerId, syncedKycTier: tier, cardEligible: null });
      return { kind: "awaiting_verdict", operation: `submit_kyc_tier_${tier}`, detail: "FULL KYC accepted; awaiting issuer verdict" };
    }

    const customer = await issuer.submitCustomerKyc({ customerId: existing.customerId, profile: built.profile });
    await saveProviderCustomer({ userId, provider, customerId: customer.customerId, syncedKycTier: tier, status: customer.status, tier: customer.providerTier ?? null, cardEligible: customer.cardEligible ?? null });
    if (tier >= FULL_KYC_TIER && customer.cardEligible !== true) {
      return { kind: "awaiting_verdict", operation: `submit_kyc_tier_${tier}`, detail: "KYC submitted; awaiting issuer verdict" };
    }
    return { kind: "synced", operation: `submit_kyc_tier_${tier}` };
  } catch (err) {
    if (err instanceof UnsupportedOperationError) return { kind: "skipped", detail: err.message };
    const message = err instanceof Error ? err.message : String(err);
    if (isDefinitiveIdentityCollision(message)) {
      const adopted = await reconcileExistingProviderCustomerCollision({
        userId,
        provider,
        requireDurableCollision: false,
      });
      if (adopted) {
        // The create-call fence remains an immutable record that a POST was attempted, while this
        // marker records that a durable mapping now exists. A subsequent pass therefore performs
        // normal FULL KYC and never retries POST /customers.
        await markCustomerMappingAccepted?.();
        if (tier > 1) {
          return {
            kind: "advanced",
            operation: "adopted_existing_provider_customer",
            detail: "existing provider customer adopted; FULL KYC is queued for the next claimed pass",
          };
        }
        return { kind: "synced", operation: "adopted_existing_provider_customer" };
      }
      const collisionGuidance =
        "identity has been used by another customer; an operator must free or merge the issuer customer before retrying";
      return {
        kind: "skipped",
        detail: `identity_collision: a unique verified provider customer could not be adopted; ${collisionGuidance}`,
      };
    }
    if (/field validation for '?Document'?|Tier\d+\.Document/i.test(message)) return { kind: "skipped", detail: message };
    return { kind: "failed", detail: message };
  }
}

async function claimedUpdate(id: number, token: string, fragment: ReturnType<typeof sql>): Promise<void> {
  await db.execute(sql`UPDATE card_kyc_sync SET ${fragment}, claim_token = NULL, lease_expires_at = NULL, updated_at = now() WHERE id = ${id} AND status = 'processing' AND claim_token = ${token}::uuid`);
}
async function markClaimedSynced(id: number, token: string, operation: string) {
  await claimedUpdate(id, token, sql`status='synced', operation=${operation}, synced_at=now(), last_error=NULL`);
}
async function markClaimedSkipped(id: number, token: string, detail: string) {
  await claimedUpdate(id, token, sql`status='skipped', last_error=${detail.slice(0, 500)}`);
}
async function markClaimedNeedsReview(id: number, token: string, detail: string) {
  await claimedUpdate(id, token, sql`status='needs_review', last_error=${detail.slice(0, 500)}`);
}
async function markClaimedAdvanced(id: number, token: string, attemptsBefore: number, operation: string, detail: string) {
  await claimedUpdate(id, token, sql`status='pending', attempts=${attemptsBefore + 1}, operation=${operation}, next_attempt_at=now(), last_error=${detail.slice(0, 500)}`);
}
async function markClaimedAwaiting(id: number, token: string, attemptsBefore: number, detail: string) {
  const attempts = attemptsBefore + 1;
  await claimedUpdate(id, token, sql`status='awaiting_verdict', attempts=${attempts}, next_attempt_at=${nextAttemptAt(attempts)}, last_error=${detail.slice(0, 500)}`);
}
async function markClaimedFailed(id: number, token: string, attemptsBefore: number, detail: string): Promise<boolean> {
  const attempts = attemptsBefore + 1;
  const abandoned = attempts >= MAX_ATTEMPTS;
  await claimedUpdate(id, token, sql`status=${abandoned ? "abandoned" : "failed"}, attempts=${attempts}, next_attempt_at=${abandoned ? new Date(Date.now() + 86_400_000) : nextAttemptAt(attempts)}, last_error=${detail.slice(0, 500)}`);
  return abandoned;
}

/** Webhooks settle the durable queue immediately instead of waiting for the next poll. */
export async function settleCardKycVerdict(args: { userId: string; provider: ProviderName; cardEligible?: boolean; status?: string | null }): Promise<void> {
  if (args.cardEligible === true) {
    await db.execute(sql`UPDATE card_kyc_sync SET status='synced', synced_at=now(), claim_token=NULL, lease_expires_at=NULL, last_error=NULL, updated_at=now() WHERE user_id=${args.userId} AND provider=${args.provider} AND (provider_call_started_at IS NOT NULL OR provider_accepted_at IS NOT NULL) AND status IN ('awaiting_verdict','processing','failed')`);
  } else if (args.cardEligible === false && issuerHasReachedVerdict(args.status)) {
    await db.execute(sql`UPDATE card_kyc_sync SET status='needs_review', claim_token=NULL, lease_expires_at=NULL, last_error=${`issuer terminal KYC status: ${args.status ?? "unknown"}`}, updated_at=now() WHERE user_id=${args.userId} AND provider=${args.provider} AND (provider_call_started_at IS NOT NULL OR provider_accepted_at IS NOT NULL) AND status IN ('awaiting_verdict','processing','failed')`);
  }
}

export interface CardKycSyncRow {
  tier: number;
  provider: string;
  status: string;
  attempts: number;
  lastError: string | null;
  syncedAt: Date | null;
  nextAttemptAt: Date | null;
}

export async function cardKycSyncRowsFor(userId: string): Promise<CardKycSyncRow[]> {
  try {
    const result = await db.execute(sql`
      SELECT tier, provider, status, attempts, last_error, synced_at, next_attempt_at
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
      nextAttemptAt: r.next_attempt_at ? new Date(String(r.next_attempt_at)) : null,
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
      lga: users.lga,
      state: users.state,
      postalCode: users.postalCode,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!u) return [];
  const missing: string[] = [];
  if (!u.streetAddress?.trim()) missing.push("street");
  if (!u.city?.trim() && !u.lga?.trim()) missing.push("city");
  if (!u.state?.trim()) missing.push("state");
  if (!u.postalCode?.trim()) missing.push("postalCode");
  return missing;
}

function issuerHasReachedVerdict(status: string | null | undefined): boolean {
  // "APPROVED" describes the customer record, not a negative card-KYC verdict. Swerv's
  // sandbox can return APPROVED/ONE for a short period after accepting FULL KYC. Treating every
  // non-PENDING word as terminal poisoned that legitimate transition into needs_review.
  // Only explicit negative outcomes stop polling; unknown/transitional states remain bounded by
  // the worker's existing attempt and 24-hour review limits.
  const normalized = (status ?? "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return new Set([
    "FAILED",
    "REJECTED",
    "DECLINED",
    "BLOCKED",
    "SUSPENDED",
    "BLACKLISTED",
  ]).has(normalized);
}

const ISSUER_ACTION_REQUIRED = {
  eligible: false as const,
  code: "ISSUER_KYC_ACTION_REQUIRED" as const,
  terminal: true as const,
  retryable: false as const,
  message:
    "Your card verification needs attention. Please contact support@pulsepay.com.ng " +
    "and we'll help you sort it out.",
};

export type CardEligibilityCode =
  | "ELIGIBLE"
  | "KYC_TIER_REQUIRED"
  | "ISSUER_CUSTOMER_MISSING"
  | "ISSUER_KYC_PENDING"
  | "ISSUER_KYC_ACTION_REQUIRED"
  | "ISSUER_USD_DOCUMENTS_REQUIRED"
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
  retryable?: boolean;
  retryAfterMs?: number;
  terminal?: boolean;
}

function safeIssuerDiagnosticValue(value: string | null): string {
  const normalized = (value ?? "missing").trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  return normalized.length > 0 && normalized.length <= 40 ? normalized : "UNRECOGNIZED";
}

function safeQueueRefusalCategory(value: string | null | undefined): string {
  const message = value ?? "";
  // Classify the complete error before falling back to its operation prefix. A persisted Swerv
  // error commonly begins "createCustomer:", which previously hid whether the exhaustion came
  // from authentication, validation, an identity collision, or an ambiguous outage.
  if (/timeout|timed out|aborted|outcome unknown/i.test(message)) return "ambiguous_timeout";
  if (/rate limit|(^|[^0-9])429([^0-9]|$)/i.test(message)) return "rate_limit";
  if (/already exist|duplicate|used by another|(^|[^0-9])409([^0-9]|$)/i.test(message)) return "identity_collision";
  if (/unavailable|could not reach|(^|[^0-9])50[0-9]([^0-9]|$)/i.test(message)) return "provider_unavailable";
  if (/validation|(^|[^0-9])(400|422)([^0-9]|$)|required/i.test(message)) return "validation";
  if (/auth|unauthori[sz]ed|credential|(^|[^0-9])40[13]([^0-9]|$)/i.test(message)) return "authentication";
  if (/invalid/i.test(message)) return "validation";
  if (/issuer terminal KYC status/i.test(message)) return "issuer_terminal_status";
  if (/create_customer outcome is uncertain/i.test(message)) return "customer_create_unknown";
  if (/verdict was not resolved/i.test(message)) return "verdict_timeout";
  const coded = message.match(/^([a-z][a-z0-9_-]{1,79}):/i)?.[1];
  if (coded) return coded.toLowerCase();
  return message ? "other" : "none";
}

function isDefinitiveIdentityCollision(message: string | null | undefined): boolean {
  const value = message ?? "";
  // A transport/timeout result remains ambiguous even if a provider copied a conflicting word
  // into it. Only an identity-specific duplicate response is safe to reconcile. Swerv can report
  // that response as HTTP 422, so do not reject 422 merely for its status; a generic duplicate
  // field validation or any HTTP 400 remains outside this recovery path.
  if (/timeout|timed out|aborted|outcome unknown|unavailable|could not reach|rate limit|(^|[^0-9])429([^0-9]|$)|(^|[^0-9])50[0-9]([^0-9]|$)|(^|[^0-9])400([^0-9]|$)/i.test(value)) {
    return false;
  }
  return /(?:identity|bvn|nin)[\s\S]{0,80}(?:has been used by another[\s]+customer|used by another customer|already exists|duplicate)|(?:has been used by another[\s]+customer|used by another customer|already exists|duplicate)[\s\S]{0,80}(?:identity|bvn|nin)/i.test(value);
}

type ExactCustomerLookupIssuer = {
  findCustomerByExactMatch?: (params: {
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
  }) => Promise<CustomerDTO | null>;
};

async function collisionQueueRowsFor(
  userId: string,
  provider: ProviderName,
  maxTier: number,
): Promise<Array<{ id: number; tier: number }>> {
  const result = await db.execute(sql`
    SELECT id, tier, last_error
      FROM card_kyc_sync
     WHERE user_id=${userId}
       AND provider=${provider}
       AND tier <= ${maxTier}
       AND status IN ('skipped','abandoned','needs_review','failed')
  `);
  return normaliseRows(result)
    .filter((row) => isDefinitiveIdentityCollision(String(row.last_error ?? "")))
    .map((row) => ({ id: Number(row.id), tier: Number(row.tier) }))
    .filter((row) => Number.isFinite(row.id) && SYNCABLE_TIERS.includes(row.tier));
}

/**
 * Reconciles only a definitive identity collision with an adapter-proved unique customer.
 * It is deliberately not a generic retry/recovery path: no match, unsupported adapter, missing
 * verified profile, ambiguous provider error, or an already-owned provider ID changes no queue row.
 */
export async function reconcileExistingProviderCustomerCollision(args: {
  userId: string;
  provider: ProviderName;
  requireDurableCollision?: boolean;
}): Promise<CustomerDTO | null> {
  const { userId, provider, requireDurableCollision = true } = args;
  if (await getProviderCustomer(userId, provider)) return null;

  const [localUser] = await db
    .select({ kycTier: users.kycTier })
    .from(users)
    .where(eq(users.id, userId));
  const localTier = localUser?.kycTier ?? 0;
  if (localTier < FULL_KYC_TIER) return null;

  const built = await buildVerifiedProfile(userId, FULL_KYC_TIER);
  if (!built.ok) return null;
  const profile = built.profile;
  if (!profile.firstName || !profile.lastName || !profile.email || !profile.phone) return null;

  let collisionRows: Array<{ id: number; tier: number }> = [];
  if (requireDurableCollision) {
    collisionRows = await collisionQueueRowsFor(userId, provider, localTier);
    if (collisionRows.length === 0) return null;
  }

  const issuer = cardIssuerFor(KYC_SYNC_CURRENCY) as ReturnType<typeof cardIssuerFor> & ExactCustomerLookupIssuer;
  if (typeof issuer.findCustomerByExactMatch !== "function") return null;

  let customer: CustomerDTO | null;
  try {
    customer = await issuer.findCustomerByExactMatch({
      firstName: profile.firstName,
      lastName: profile.lastName,
      email: profile.email,
      phone: profile.phone,
    });
  } catch {
    return null;
  }
  if (!customer?.customerId || customer.status === "FAILED") return null;
  if (!(await isProviderCustomerAvailableForAdoption(userId, provider, customer.customerId))) return null;

  // A provider's current tier/eligibility observation is recorded, but never treated as proof that
  // this local profile's FULL KYC was delivered. The normal durable worker must still submit/poll.
  await saveProviderCustomer({
    userId,
    provider,
    customerId: customer.customerId,
    status: customer.status,
    tier: customer.providerTier ?? null,
    cardEligible: customer.cardEligible ?? null,
  });

  for (const row of collisionRows) {
    await db.execute(sql`
      UPDATE card_kyc_sync
         SET status='pending', attempts=0, next_attempt_at=now(), last_error=NULL,
             operation='adopted_existing_provider_customer', claim_token=NULL,
             lease_expires_at=NULL, updated_at=now()
       WHERE id=${row.id}
         AND status IN ('skipped','abandoned','needs_review','failed')
    `);
  }
  return customer;
}

export interface CollisionReconcileStats {
  considered: number;
  adopted: number;
}

/**
 * Reconciles a small, durable set of explicit collision rows independently of an HTTP request.
 * This uses only the exact-contact, read-only provider lookup; it never retries POST /customers.
 */
export async function drainProviderCustomerCollisionReconciliations(): Promise<CollisionReconcileStats> {
  const stats = { considered: 0, adopted: 0 };
  try {
    const result = await db.execute(sql`
      SELECT DISTINCT q.user_id, q.provider
        FROM card_kyc_sync q
       WHERE q.status IN ('skipped','abandoned','needs_review','failed')
         AND q.last_error ~* '((identity|bvn|nin).{0,80}(has been used by another[[:space:]]+customer|used by another customer|already exists|duplicate)|((has been used by another[[:space:]]+customer|used by another customer|already exists|duplicate).{0,80}(identity|bvn|nin)))'
         AND q.last_error !~* '(timeout|timed out|aborted|outcome unknown|unavailable|could not reach|rate limit|(^|[^0-9])429([^0-9]|$)|(^|[^0-9])50[0-9]([^0-9]|$)|(^|[^0-9])400([^0-9]|$))'
       ORDER BY q.user_id
       LIMIT 5
    `);
    const candidates = normaliseRows(result);
    for (const candidate of candidates) {
      const provider = String(candidate.provider ?? "") as ProviderName;
      if (provider !== cardIssuerName(KYC_SYNC_CURRENCY)) continue;
      stats.considered += 1;
      const adopted = await reconcileExistingProviderCustomerCollision({
        userId: String(candidate.user_id),
        provider,
      });
      if (adopted) stats.adopted += 1;
    }
  } catch (err) {
    console.error(
      `[CardKycSync] collision reconciliation pass failed: ` +
        `${err instanceof Error ? err.name : "unknown error"}`,
    );
  }
  return stats;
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
  let record = await getProviderCustomer(userId, provider);

  if (!record?.customerId) {
    // Self-healing must finish before we describe this as temporary. Previously these were
    // fire-and-forget calls, then the route returned ISSUER_CUSTOMER_MISSING even when the only
    // durable row was already skipped/abandoned/needs_review. The app consequently showed an
    // endless spinner while the worker correctly had no due work.
    await enqueueAllApprovedTiers(userId, "eligibility_check_self_heal");
    await reviveSkippedCardKycSync(userId, "eligibility_check_self_heal");
    await reviveAbandonedAuthenticationFailures(userId, provider);
    await reconcileExistingProviderCustomerCollision({ userId, provider });
    record = await getProviderCustomer(userId, provider);

    if (!record?.customerId) {
      const queueRows = await cardKycSyncRowsFor(userId);
      const durable = queueRows.find((row) => row.provider === provider && row.tier >= requiredTier);
      const terminal = durable?.status === "needs_review"
        || durable?.status === "abandoned"
        || durable?.status === "skipped";

      if (terminal || !durable) {
        // Log only machine state and a refusal category. Never log the KYC payload or provider
        // wording, which may contain identity numbers.
        const refusal = safeQueueRefusalCategory(durable?.lastError ?? "queue_missing:");
        console.warn(
          `[CardEligibility] issuer customer cannot progress automatically: ` +
            `user=${userId} provider=${provider} tier=${requiredTier} ` +
            `queue=${durable?.status ?? "missing"} refusal=${refusal}`,
        );
        return { ...base, ...ISSUER_ACTION_REQUIRED };
      }

      const retryAfterMs = Math.max(
        1_000,
        (durable.nextAttemptAt?.getTime() ?? Date.now() + 5_000) - Date.now(),
      );
      return {
        ...base,
        eligible: false,
        code: "ISSUER_CUSTOMER_MISSING",
        retryable: true,
        retryAfterMs,
        message:
          "We're setting up your card profile now. This usually takes a couple of minutes — " +
          "check back shortly and you'll be able to create your card.",
      };
    }
  }

  const withSynced = { ...base, syncedKycTier: record.syncedKycTier };
  const tierDelivered = (record.syncedKycTier ?? 0) >= requiredTier;
  if (record.cardEligible === true && tierDelivered) {
    // Swerv's tier ONE (BVN, DOB, phone, address) is enough for a naira card. A USD card needs
    // tier TWO, which requires an ID document image and passport photograph PulsePay does not
    // collect yet, so say so plainly instead of taking an issuance fee Swerv would refuse.
    if (currency === "USD" && (parseSwervTier(record.tier) ?? 0) < 2) {
      const docs = await usdDocumentsFor(userId);
      if (docs) {
        return {
          ...withSynced,
          eligible: false,
          code: "ISSUER_KYC_PENDING",
          terminal: false,
          retryable: true,
          message: "We are checking your ID for the USD card. This usually takes a few minutes.",
        };
      }
      return {
        ...withSynced,
        eligible: false,
        code: "ISSUER_USD_DOCUMENTS_REQUIRED",
        terminal: true,
        retryable: false,
        message: "A USD card needs a photo of your ID and a passport photograph. Add them to continue.",
      };
    }
    return { ...withSynced, eligible: true, code: "ELIGIBLE", message: "Eligible." };
  }

  const queueRows = await cardKycSyncRowsFor(userId);
  const durable = queueRows.find((row) => row.provider === provider && row.tier >= requiredTier);
  if (durable?.status === "needs_review" || durable?.status === "abandoned" ||
      (tierDelivered && record.cardEligible === false && issuerHasReachedVerdict(record.status))) {
    console.warn(
      `[CardEligibility] mapped issuer customer needs review: user=${userId} provider=${provider} ` +
        `providerStatus=${safeIssuerDiagnosticValue(record.status)} ` +
        `providerTier=${safeIssuerDiagnosticValue(record.tier)} ` +
        `syncedTier=${record.syncedKycTier ?? "missing"} cardEligible=${record.cardEligible ?? "unknown"} ` +
        `queue=${durable?.status ?? "missing"} ` +
        `refusal=${safeQueueRefusalCategory(durable?.lastError)}`,
    );
    return { ...withSynced, ...ISSUER_ACTION_REQUIRED };
  }

  const retryAfterMs = Math.max(1_000, (durable?.nextAttemptAt?.getTime() ?? Date.now() + 5_000) - Date.now());
  return {
    ...withSynced,
    eligible: false,
    code: "ISSUER_KYC_PENDING",
    retryable: true,
    retryAfterMs,
    message:
      `We're still verifying your details. You'll be able to create your ${currency} card as ` +
      `soon as that's done — there's nothing else for you to do.`,
  };
}
