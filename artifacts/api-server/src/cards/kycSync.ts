/**
 * Synchronising APPROVED PulsePay KYC tiers to the card issuer, ahead of demand.
 *
 * ## What this is for
 *
 * A customer should already be a verified customer at the card issuer by the time
 * they ask for a card, so issuance never has to start KYC from zero. So every time
 * PulsePay approves a KYC tier, that tier's verified data is queued for delivery to
 * the issuer — whether or not the customer has ever mentioned wanting a card.
 *
 * ```
 *   PulsePay Tier 1 approved  →  create the issuer customer + submit tier-1 identity
 *   PulsePay Tier 2 approved  →  submit the full KYC the issuer requires
 *   PulsePay Tier 3 approved  →  submit the verified address
 *   issuer reports the customer ready  →  the customer becomes card-eligible
 * ```
 *
 * ## This is NOT a second KYC system
 *
 * PulsePay's tiered KYC remains the only KYC system and the only authority. Nothing
 * here verifies anything, collects anything, or defines a tier. It reads what
 * PulsePay has *already* verified and forwards it. The tier definitions in
 * `limits.ts` are untouched, and this module never writes `users.kycTier`.
 *
 * ## Three rules that shape the design
 *
 * **1. Never present unverified data as verified.** `buildVerifiedProfile` includes a
 * field only when PulsePay can show it was actually verified — the BVN only when
 * `bvnVerified` is true *and* `identityStatus` is `VERIFIED`, the ID document only at
 * Tier 2 or above, the address only when the structured columns are populated. A
 * sandbox `SIMULATED` identity is refused outright rather than forwarded as
 * approved, because that is exactly the misrepresentation the rule exists to
 * prevent.
 *
 * **2. Approval is the trigger, and it must not be breakable.** Enqueueing happens
 * inside the request or webhook that grants the tier, so `enqueueCardKycSync` never
 * throws — a provider problem must not fail a KYC approval the customer has
 * legitimately earned. The two previous attempts at this were `setImmediate` blocks
 * with `console.warn` error handling, so an outage left customers silently
 * unregistered with no record it had been tried.
 *
 * **3. At most one sync per tier, however many times approval is observed.** Tier
 * approval fires more than once for one customer: the 9PSB webhook and the hourly
 * reconciler funnel through the same `applyAccountUpgrade`, and a redelivered webhook
 * re-runs it. `UNIQUE (user_id, provider, tier)` plus an upsert that does nothing on
 * conflict makes that harmless.
 *
 * ## Sensitive data
 *
 * The outbox row stores no KYC data at all — only *that* tier N is due for this
 * user. The payload is rebuilt from the authoritative `users` columns at send time,
 * with `decryptPii` called at that moment and the plaintext never logged, never put
 * in an error message, and never written back. `describeProfileForLog` exists so
 * callers that must log something can log field presence instead of field values.
 */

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

/**
 * The currency whose issuer receives KYC.
 *
 * USD, because that is the card programme with a KYC requirement — Swerv requires
 * full KYC for a USD card. Named rather than inlined so a future NGN issuer with its
 * own KYC needs is one edit.
 */
const KYC_SYNC_CURRENCY: CardCurrency = "USD";

/** Tiers worth forwarding. Tier 0 is "no verification performed" and has nothing to send. */
export const SYNCABLE_TIERS: readonly number[] = [1, 2, 3];

/**
 * The tier at which the issuer's full-KYC requirement is met.
 *
 * Swerv requires Full KYC for the USD virtual card, and PulsePay's Tier 2 is the
 * identity-document tier — the point at which a government ID has been verified.
 * This is the same threshold `POST /api/cards/create` already enforces
 * (`MIN_CARD_TIER`), stated here so the eligibility rule and the sync agree.
 */
export const FULL_KYC_TIER = 2;

/**
 * Retry spacing, in minutes, reused from the card lifecycle's provider-sync backoff.
 *
 * The last entry is the ceiling: attempts continue at four-hour intervals rather than
 * stopping, because a customer stuck unregistered at the issuer is a customer who
 * cannot get a card, and giving up silently is the outcome this whole module exists
 * to prevent. `MAX_ATTEMPTS` bounds it so a permanently-rejected profile does end up
 * in front of an operator.
 */
const RETRY_BACKOFF_MINUTES = [1, 5, 15, 60, 240] as const;

/**
 * After this many failures the row is abandoned and needs a human.
 *
 * Twelve attempts spans roughly a day and a half of backoff, which covers a provider
 * outage comfortably. Beyond that the cause is almost certainly the profile itself —
 * a rejected document, a name mismatch — and more attempts will not fix it.
 */
const MAX_ATTEMPTS = 12;

/** How many rows one pass will process. Bounded to protect the provider's rate limit. */
const BATCH_SIZE = 25;

function nextAttemptAt(attempts: number): Date {
  const idx = Math.min(attempts, RETRY_BACKOFF_MINUTES.length) - 1;
  const minutes = RETRY_BACKOFF_MINUTES[Math.max(0, idx)];
  return new Date(Date.now() + minutes * 60_000);
}

// ── Enqueue ──────────────────────────────────────────────────────────────────

/**
 * Queue a tier's verified KYC for delivery to the card issuer.
 *
 * Safe to call from inside a tier-approval path: it never throws and never returns a
 * rejected promise. A failure to enqueue is logged and nothing else — the customer
 * keeps the tier they earned, and the hourly worker's re-scan is not the recovery
 * path, so the log line is the signal that one was lost.
 *
 * Call this AFTER the tier has been written, not before. The worker re-checks
 * `users.kycTier` at send time and will skip a row whose tier was never actually
 * granted, but enqueueing first would make that skip the normal case rather than the
 * exception.
 */
export async function enqueueCardKycSync(args: {
  userId: string;
  tier: number;
  /** Overrides the issuer. Defaults to the configured USD card issuer. */
  provider?: ProviderName;
  /** Why this was queued, for the audit trail. */
  reason?: string;
}): Promise<void> {
  try {
    if (!SYNCABLE_TIERS.includes(args.tier)) return;

    const provider = args.provider ?? cardIssuerName(KYC_SYNC_CURRENCY);

    // Nothing to queue for an issuer that cannot be called. Recorded as `skipped`
    // rather than dropped, so "why is this customer not at the provider" has an
    // answer other than silence.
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
    // Deliberately swallowed. See rule 2 in the module doc.
    console.error(
      `[CardKycSync] could not queue tier ${args.tier} for user ${args.userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Queue every tier the user has already reached.
 *
 * For the case where sync is introduced after a customer is already verified, and for
 * an admin override that jumps several tiers at once. The unique index makes this
 * idempotent, so it is safe to call repeatedly.
 */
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

/** What the issuer says about a customer right now, as far as card eligibility is concerned. */
type IssuerVerdict = {
  /** `undefined` when the issuer gave no answer to the card question. */
  cardEligible?: boolean;
  status?: string | null;
};

/**
 * Ask the issuer again what it thinks of this customer, and record the answer.
 *
 * Used when the stored verdict contradicts itself — the required tier was delivered, so the issuer
 * has an opinion, yet `card_eligible` is not `true`. See the long note at the call site.
 *
 * Returns what the issuer now says, or `undefined` when it could not be asked. Never throws: it runs
 * inside an eligibility read whose job is to answer a screen, and a provider outage has to degrade to
 * "still verifying" rather than break the screen.
 *
 * The status is returned alongside the verdict rather than folded into a bare boolean, because a
 * `false` only means a refusal when the issuer has actually reached one — the caller applies the same
 * `issuerHasReachedVerdict` rule to a fresh answer as to a stored one.
 *
 * Only `card_eligible`, `status` and the provider's own tier string are written. `syncedKycTier` is
 * deliberately left alone: this submits nothing, so it must not claim a tier was delivered by it.
 */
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

/**
 * Bring forward any waiting KYC sync for this customer, so the next pass picks it up.
 *
 * ## The gap this closes
 *
 * The retry schedule tops out at four-hour intervals, which is right for a provider outage and
 * wrong for the one case that is not an outage: a submission that failed because PulsePay was
 * MISSING SOMETHING THE CUSTOMER HAS NOW SUPPLIED.
 *
 * Observed exactly: a customer's tier-2 sync failed five times for want of a postcode, its next
 * attempt was set four hours out, the customer then added the postcode — and the card screen went on
 * saying their verification could not be completed. Their fix had landed and nothing was going to
 * look at it for hours. From the outside that is indistinguishable from the fix not working, which
 * is how a customer ends up entering the same field over and over.
 *
 * So supplying a missing detail resets the clock. Only `nextAttemptAt` moves: `attempts` is left
 * alone so `MAX_ATTEMPTS` still bounds a genuinely broken profile and it still reaches an operator
 * rather than retrying forever.
 *
 * Never throws. It is called from response paths whose real job is something else, and a failure to
 * reschedule must not fail a profile save.
 */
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
  /*
   * A `skipped` row is not reached by the UPDATE above, and every caller of this function means
   * "this customer's situation has changed, reconsider anything waiting on them" — which includes the
   * rows that stopped because of the situation that just changed. See `reviveSkippedCardKycSync`.
   */
  await reviveSkippedCardKycSync(userId, reason);
}

/**
 * Refusals that can stop being true.
 *
 * `syncOne` records a profile refusal verbatim as `${refusal}: ${detail}`, so the prefix identifies
 * the cause without parsing prose. Every one of these describes something PulsePay had not verified
 * YET, and all of them are cleared by an ordinary customer or operator action: a tier granted, an
 * identity verified, a document uploaded, a postcode typed in.
 *
 * Deliberately excludes `user_not_found` (nothing to revive) and — by omission — every issuer-side
 * refusal: "BVN has been used by another customer" and Swerv's Tier-2 document validation are matched
 * on the provider's wording and recorded WITHOUT a refusal prefix, so they can never be revived here.
 * Those two need an operator, and reviving them would loop a row through skip → revive → skip on
 * every profile save while re-hitting the provider each time.
 */
const REVIVABLE_REFUSALS: readonly ProfileRefusal[] = [
  "tier_not_reached",
  "identity_not_verified",
  "identity_simulated",
  "missing_name",
  "missing_document",
  "missing_address",
];

/**
 * Put a `skipped` row back in the queue once the thing it was waiting for has arrived.
 *
 * ## The gap this closes
 *
 * `skipped` was terminal. Nothing revived it: `retryCardKycNow` only touched `pending` and `failed`,
 * and `enqueueCardKycSync` is `ON CONFLICT DO NOTHING`, so a second enqueue for the same
 * (user, provider, tier) silently changed nothing. A refusal was treated as permanent because at the
 * moment it was recorded it *was* — "nothing the provider does will change whether PulsePay verified
 * the data" is true, and it is also not the whole story, because PulsePay's own verification changes.
 *
 * Found on two real customers:
 *
 *   - a tier-2 row skipped `identity_simulated: identityStatus is SIMULATED` — a sandbox-granted
 *     identity. The customer was later reconciled against 9PSB and is now genuinely `VERIFIED`, and
 *     the row stayed skipped, so she was never registered with the card issuer at all. No provider
 *     customer, no card, and nothing in the system was ever going to try again.
 *   - the sibling case in `syncOne`'s own documentation, which promises "the document has to be
 *     verified first, and only then will this tier be re-queued". Nothing re-queued it. This is the
 *     code that makes that sentence true.
 *
 * ## Why it re-asks rather than trusts the reason
 *
 * Two independent conditions have to hold: the recorded cause is one that CAN clear
 * (`REVIVABLE_REFUSALS`), and it demonstrably HAS cleared — judged by re-running
 * `buildVerifiedProfile`, the same function that refused in the first place. So a row is only revived
 * when the very check that stopped it now passes. A stale reason string cannot resurrect a row on its
 * own, and no new source of truth is introduced for what "verified" means.
 *
 * `attempts` is reset because this row never spent its budget on attempts: it was refused before the
 * provider was called. Leaving a count from an unrelated earlier failure would shorten the retry
 * budget for what is effectively a first submission.
 *
 * Never throws, for the same reason as its neighbours: it runs on paths whose real job is something
 * else, and a failure to reschedule must not fail a profile save. Returns how many rows moved, which
 * is what the tests assert on.
 */
export async function reviveSkippedCardKycSync(userId: string, reason?: string): Promise<number> {
  let revived = 0;
  try {
    const rows = await db.execute(sql`
      SELECT id, tier, last_error
        FROM card_kyc_sync
       WHERE user_id = ${userId}
         AND status = 'skipped'
    `);
    const candidates = (rows as unknown as { rows?: Array<Record<string, unknown>> }).rows ?? [];

    for (const row of candidates) {
      const lastError = String(row.last_error ?? "");
      const refusal = REVIVABLE_REFUSALS.find((r) => lastError.startsWith(`${r}:`));
      if (!refusal) continue;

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
      console.log(
        `[CardKycSync] revived tier ${tier} for user ${userId} — "${refusal}" no longer holds` +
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

// ── Profile construction ─────────────────────────────────────────────────────

/** Why a profile could not be built, or could not be sent as verified. */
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

/**
 * Assemble the verified profile for a tier, or refuse.
 *
 * Every inclusion is conditional on PulsePay having actually verified the field. The
 * refusals are as important as the successes: a refusal means "PulsePay cannot
 * honestly assert this", and the correct response is to not send it, not to send it
 * with a caveat.
 */
export async function buildVerifiedProfile(
  userId: string,
  tier: number,
): Promise<ProfileResult> {
  /*
   * An explicit projection, not `select()`.
   *
   * `db.select().from(users)` enumerates every one of the table's ~120 columns, so it
   * reads a great deal this function does not use — including several encrypted blobs
   * and biometric templates that have no business being pulled into memory to build a
   * KYC payload. Naming the columns keeps the read minimal and makes the set of fields
   * this module can possibly forward auditable from one place.
   */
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
      // Both columns, always together: the plaintext one is legacy-only and a
      // projection carrying just it reads as "no date of birth on file".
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

  // Re-check the tier at send time. The row may have been queued by a path that was
  // later rolled back, or the user may have been downgraded.
  if ((user.kycTier ?? 0) < tier) {
    return {
      ok: false,
      refusal: "tier_not_reached",
      detail: `user is at tier ${user.kycTier ?? 0}, row is for tier ${tier}`,
    };
  }

  /*
   * A simulated identity is not a verified identity.
   *
   * `POST /api/kyc/tier1` writes `identityStatus: "SIMULATED"` when it grants a tier
   * in a sandbox where 9PSB is unavailable. That customer has a `kycTier` of 1 and a
   * BVN nobody checked. Forwarding it would tell the card issuer we had verified an
   * identity we had not — the precise misrepresentation the "do not send unverified
   * information as approved" rule forbids. Refused, and visible as a distinct reason
   * so it is not mistaken for a provider fault.
   */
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

  /*
   * The date of birth, with a failure to READ it kept distinct from an absence.
   *
   * The issuer decides for itself whether it can accept a customer without one, so an
   * absent date is passed through as `undefined` exactly as before. But a date that
   * exists and could not be decrypted — a rotated KYC_ENCRYPTION_KEY — would otherwise
   * be submitted to the card issuer as "this customer has no date of birth", which is
   * a false statement to a regulated counterparty about a customer whose data is
   * actually intact. Same reasoning, and same `console.error` convention, as
   * `safeDecrypt` below.
   */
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

  // BVN — verified at Tier 1. Decrypted here and nowhere earlier.
  if (user.bvnEncrypted) {
    try {
      profile.bvn = decryptPii(user.bvnEncrypted);
    } catch {
      // A decryption failure means a rotated key or corrupt ciphertext. Send the rest
      // rather than nothing; the issuer's own requirements decide whether that is
      // enough. Never log the ciphertext.
      console.error(`[CardKycSync] could not decrypt the BVN for user ${userId}`);
    }
  }

  // Identity document — verified at Tier 2. Only included from Tier 2 up, because
  // below that PulsePay has not verified a document at all.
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

  /*
   * Address.
   *
   * The structured columns are the only trustworthy source. `users.address` is
   * documented as derived and not authoritative, and `POST /api/kyc/address`
   * concatenates city and state into it without writing the structured columns — so
   * parsing it back is guesswork. If the structured address is absent the address is
   * simply omitted; at Tier 3, where address verification IS the tier, that is a
   * refusal instead, because a Tier 3 sync with no address has nothing to say.
   */
  /*
   * ── ONE address builder ──────────────────────────────────────────────────────
   *
   * There were briefly two. A helper added above also assembled `profile.address`, including the
   * postcode — and this block then overwrote it without one, so the postcode was silently discarded
   * on every single sync and the issuer refused every submission. The helper is gone; this is the
   * only place `profile.address` is built.
   *
   * That is worth a sentence because the two builders were nine lines apart and agreed on every
   * field except the one that mattered, which is exactly the shape of bug that survives review.
   */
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
      /*
       * Required by the USD issuer, collected on the profile step, and absent for every customer who
       * onboarded before that field existed. Passed through as `undefined` rather than defaulted:
       * `SwervAdapter` refuses the submission and names it, which is what surfaces the gap to the
       * customer as a single missing field instead of a mysterious provider rejection.
       */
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

/**
 * Map PulsePay's numeric 9PSB ID-type code onto a provider-neutral name.
 *
 * `1` NIN, `2` driver's licence, `3` voter's card, `4` passport — the §6a codes
 * stored in `users.kycIdType`. `ninVerified` is the fallback signal for rows written
 * before that column existed.
 */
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

/**
 * A log-safe description of a profile: which fields are present, never their values.
 * Use this anywhere a profile would otherwise be tempting to log.
 */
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

// ── Drain ────────────────────────────────────────────────────────────────────

export interface SyncStats {
  considered: number;
  synced: number;
  retried: number;
  abandoned: number;
  skipped: number;
  /**
   * Rows that made real progress at the provider without delivering their own tier.
   *
   * Counted separately from `synced` because it is not one, and separately from `retried` because
   * nothing failed. Folding it into either would make the log line say something untrue about a
   * customer's KYC.
   */
  advanced: number;
}

/**
 * Send everything due.
 *
 * Sequential on purpose: these are provider calls against a shared rate limit, and
 * the same reasoning is documented in `kycUpgradeReconciler`. Never throws — the
 * caller is a cron job whose contract is that a failure must not take anything else
 * down with it.
 */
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
  /**
   * Real progress at the provider, but NOT the tier this row is for.
   *
   * Distinct from `synced` because `synced` is a claim about what was delivered, and creating a
   * customer delivers a tier-1 identity and nothing else. See the note in `syncOne`.
   */
  | { kind: "advanced"; operation: string; detail: string }
  | { kind: "skipped"; detail: string }
  | { kind: "failed"; detail: string };

/**
 * Perform one tier's sync.
 *
 * Tier 1 creates the issuer customer when there is not one yet; every tier after that
 * submits KYC against the existing customer id. The provider decides what those calls
 * are — this function only decides *what verified data* to hand over, which is the
 * division of responsibility the architecture requires.
 */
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
    // A refusal is terminal for this row, not a transient failure: nothing the
    // provider does will change whether PulsePay verified the data. Skipped rather
    // than retried, with the reason preserved.
    return { kind: "skipped", detail: `${built.refusal}: ${built.detail}` };
  }

  const issuer = cardIssuerFor(KYC_SYNC_CURRENCY);
  const existing = await getProviderCustomer(userId, provider);

  let customer: CustomerDTO;
  let operation: string;
  /*
   * True when all that happened was creating the customer, on a row for a tier above 1.
   *
   * ## The false record this prevents
   *
   * `createCustomer` is handed six fields — first name, last name, email, BVN, date of birth, phone.
   * That is the tier-1 identity. It carries NO identity document and NO address, because those are
   * arguments to `submitCustomerKyc`, which is the other branch.
   *
   * This function then ran one unconditional `saveProviderCustomer({ syncedKycTier: tier })` for both
   * branches, so a tier-2 row that took the CREATE path recorded "tier 2 has been delivered to the
   * issuer" — and the queue row was marked `synced`, which is terminal. The tier-2 document and
   * address were never sent and never would be.
   *
   * Observed on a live customer within a minute of her row being re-queued:
   *
   *     card_kyc_sync:      status = synced   operation = create_customer   tier = 2
   *     provider_customers: synced_kyc_tier = 2   status = PENDING (the issuer's own view)
   *
   * A false statement to ourselves about what a licensed issuer has been told, and card eligibility
   * keys on exactly that number. It is the same class of defect as the placeholder token: the value
   * recorded was the value INTENDED, not the value that actually moved.
   *
   * So a creation now records the tier it really delivered — 1 — and returns `advanced`, which leaves
   * the row due. The next pass finds `existing.customerId` set, takes the `submitCustomerKyc` branch,
   * and sends the tier this row is actually for.
   */
  let createdOnly = false;

  try {
    if (!existing?.customerId) {
      // No customer yet — create one. The adapter's createCustomer submits the
      // tier-1 identity as part of creation where the provider requires it.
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
      // This issuer has no customer-KYC concept. Not a failure to retry.
      return { kind: "skipped", detail: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    /*
     * An identity already attached to a DIFFERENT customer at the issuer.
     *
     * Swerv enforces one BVN per customer and answers "BVN has been used by another customer".
     * Retrying cannot resolve that: the BVN is not going to become free, and the profile PulsePay
     * holds is not wrong. Something upstream created a second issuer customer for the same person,
     * or a test customer claimed the identity first.
     *
     * Left to the ordinary retry path this burns twelve attempts over a day and then abandons the
     * row with a message nobody reads, while the customer sits on "your verification is being
     * processed" — a sentence that will never come true. Marked skipped instead: it stops
     * immediately, records the reason, and needs an operator to merge or free the duplicate.
     *
     * Matched on the provider's wording because Swerv sends no code for it. Deliberately narrow —
     * anything else keeps retrying.
     */
    if (/has been used by another customer/i.test(message)) {
      return {
        kind: "skipped",
        detail:
          `${message} — the identity on this profile is already registered to a different ` +
          `customer at ${provider}, so retrying cannot clear it. An operator must free or merge ` +
          `the duplicate registration before this customer can be verified.`,
      };
    }
    /*
     * The issuer requires a field PulsePay cannot honestly supply.
     *
     * Observed every five minutes in production, indefinitely:
     *
     *     [Swerv] submitCustomerKyc failed [PROVIDER_UNAVAILABLE]: Key:
     *     'CustomerKycInput.Tier2.Document' Error:Field validation for 'Document' failed on the
     *     'required' tag
     *     [CardKycSync] considered=1 synced=0 retried=1 abandoned=0 skipped=0
     *
     * Swerv requires an identity document for tier 2. `buildVerifiedProfile` attaches one only when
     * PulsePay has actually VERIFIED it — the verified-data rule this whole module is built on — so
     * for a customer whose document was never verified, the payload will never carry one however
     * many times it is sent. That is not a transient failure and it is not an error to be fixed by
     * waiting: it is a missing verification.
     *
     * `PROVIDER_UNAVAILABLE` is why it looked retryable. The classifier reads a validation refusal
     * as an availability problem, so the row retried on backoff forever, taking the provider with
     * it, and nothing ever surfaced the actual cause.
     *
     * Skipped, with the reason recorded. The tier above may still succeed on its own terms — as it
     * did here, tier 3 syncing while tier 2 spun — and card eligibility keys on the delivered tier,
     * so stopping this row does not block the customer's card. What it needs is the document
     * verified, which is a customer or operator action, not a retry.
     */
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
    // The tier actually DELIVERED, not the tier this row is for. `GREATEST` in the upsert means a 1
    // written here can never lower a genuine 2 recorded by an earlier successful submission.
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

/**
 * Keep a row due, because the provider call succeeded but did not deliver this row's tier.
 *
 * Left `pending` rather than marked `synced`, so the next pass performs the submission that is
 * actually outstanding. `next_attempt_at` is now, not a backoff interval: nothing failed, and the
 * only reason a second pass is needed at all is that the customer id did not exist until a moment ago.
 *
 * `attempts` still increments, and abandonment still applies at `MAX_ATTEMPTS`.
 *
 * That is the part worth explaining, because it is the safety property rather than the feature. A row
 * that returns `advanced` forever — a provider that mints a new customer id on every call, a mapping
 * write that lands somewhere the next read does not see it — would otherwise re-queue itself with no
 * bound and call the issuer once per pass indefinitely. Progress is credited by NOT applying backoff;
 * termination is guaranteed by spending the attempt anyway.
 *
 * Returns true when the row was abandoned instead.
 */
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

/** Returns true when the row was abandoned rather than rescheduled. */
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

// ── Status, for diagnostics and eligibility ──────────────────────────────────

export interface CardKycSyncRow {
  tier: number;
  provider: string;
  status: string;
  attempts: number;
  lastError: string | null;
  syncedAt: Date | null;
}

/** Every sync row for a user, newest tier first. For the admin diagnostics view. */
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

/** Normalise the shape `db.execute` returns across driver configurations. */
function normaliseRows(result: unknown): Array<Record<string, unknown>> {
  if (!result) return [];
  const rows = Array.isArray(result)
    ? result
    : Array.isArray((result as { rows?: unknown[] }).rows)
      ? (result as { rows: unknown[] }).rows
      : [];
  return rows.filter((r): r is Record<string, unknown> => !!r && typeof r === "object");
}


// ── Card eligibility ─────────────────────────────────────────────────────────

/** Why a customer may not yet create a card of this currency. */
/**
 * Fields the USD issuer requires that PulsePay can only get from the customer.
 *
 * Deliberately narrow. It reports ONLY things a customer can fix on the profile screen — not the BVN
 * or the identity document, which are gated by the KYC tier check above and have their own flows. A
 * list that mixed the two would send somebody to a form that cannot collect what is missing.
 *
 * The postcode is the whole list today, and the reason it exists at all: Swerv requires it, 9PSB
 * requires no postcode anywhere, so it was never collected and every customer predating the field has
 * none. `city` is included because both the profile builder and Swerv require it while onboarding
 * treats it as optional — a customer who skipped it has no address forwarded at all, which used to
 * surface as an unexplained provider refusal.
 */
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

/**
 * Has the issuer actually looked at this customer and made up its mind?
 *
 * `card_eligible = false` is only a refusal if it is. The column is nullable so it can say three
 * things, and `false` is supposed to mean the issuer looked and said no — but rows written by an older
 * adapter hold `false` for customers it had merely just created, and a stored value is not something a
 * customer can be asked to fix. `PENDING`, an empty status and no status at all all mean the issuer is
 * still looking, whatever the boolean says.
 *
 * Applied to a freshly read verdict as well as a stored one, so re-reading the issuer cannot
 * reintroduce the dead end this rule exists to prevent.
 */
function issuerHasReachedVerdict(status: string | null | undefined): boolean {
  const trimmed = (status ?? "").trim();
  return trimmed !== "" && !/^pending$/i.test(trimmed);
}

/**
 * The refusal, in the customer's words rather than the issuer's.
 *
 * One definition, because it is returned from two places — the stored verdict and a freshly read one —
 * and two customers hitting the same wall must not be told two different things about it.
 */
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
  /*
   * The customer's own record is missing something the USD issuer requires, and only they can supply
   * it. Distinct from `ISSUER_KYC_PENDING` for one reason that matters: pending means wait, and this
   * means act. Reporting a missing postcode as "being processed by our card partner" would tell a
   * customer to sit and wait for something that will never happen without them.
   */
  | "CARD_DETAILS_REQUIRED";

export interface CardEligibility {
  eligible: boolean;
  code: CardEligibilityCode;
  /** Customer-safe explanation. Never contains provider wording or KYC data. */
  message: string;
  /** PulsePay's own tier, for the client to render progress. */
  kycTier: number;
  /** The tier required for this card. */
  requiredTier: number;
  /** Highest tier we have successfully delivered to the issuer. */
  syncedKycTier: number | null;
  /**
   * Field names the customer still has to provide, for `CARD_DETAILS_REQUIRED`.
   *
   * Named so the client can deep-link to the screen that collects them rather than saying "something
   * is missing" — which is the difference between a customer fixing it in thirty seconds and a support
   * ticket.
   */
  missingDetails?: string[];
}

/**
 * Whether this user may create a card of this currency.
 *
 * ## Two independent conditions, deliberately not collapsed
 *
 * 1. **PulsePay's own KYC tier.** Tier 2 — full KYC — because that is the tier at
 *    which a government identity document has been verified, and Swerv confirmed on
 *    2026-08-31 that Full KYC is required for the USD virtual card. This is the same
 *    threshold `POST /api/cards/create` has always enforced.
 * 2. **The issuer's readiness.** The issuer must hold a customer for this user and
 *    must itself consider that customer card-ready. "We successfully submitted Tier 2"
 *    is not the same statement as "the issuer accepted it", and treating them as one
 *    is how a customer gets told they are verified and then has their card request
 *    rejected at the provider.
 *
 * ## Unknown is not the same as refused
 *
 * When the issuer has not yet given a verdict (`cardEligible` is null) the answer is
 * `ISSUER_KYC_PENDING` — "still being reviewed" — rather than a refusal. A refusal is
 * only returned when the issuer actually said no. The distinction matters because one
 * of those messages tells a customer to wait and the other tells them something is
 * wrong with their documents.
 *
 * ## NGN is not gated
 *
 * The full-KYC requirement is Swerv's, for the USD programme. NGN card issuance keeps
 * whatever gate its own issuer imposes, so this returns eligible for NGN once the
 * local tier is met — changing that would be inventing a requirement no provider has
 * asked for.
 */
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

  /*
   * ── Why there is no longer an NGN short-circuit ───────────────────────────────
   *
   * This used to be:
   *
   *     // NGN cards carry no issuer-side KYC requirement of their own.
   *     if (currency !== "USD") return { eligible: true, code: "ELIGIBLE" };
   *
   * True when it was written, because naira cards had NO ISSUER — the capability pointed at a
   * retired provider and no naira card could be created at all, so there was nothing to be
   * ineligible for.
   *
   * Swerv's Verve product became the contracted naira card on 2026-09-07, and it is the SAME
   * Swerv customer record, with the same KYC, that the dollar card uses. So a naira card needs the
   * address and postcode exactly as a dollar card does — and this line was still answering
   * "eligible" for it.
   *
   * The result was the worst shape of failure available: the screen invited the customer to pay
   * ₦2,500, and `ensureCardCustomer` then failed on the missing details and returned the generic
   * "We could not complete that card action. Please try again in a moment." Nothing told them what
   * was wrong, and trying again could never fix it.
   *
   * Everything below this point already resolves the issuer from the currency, so removing the
   * short-circuit makes both currencies ask their own issuer rather than assuming.
   *
   * If a future naira issuer needs no address, that is the moment to ask the ADAPTER what it
   * requires — the same shape as `cardPinCurrencies` — rather than to reinstate a currency test.
   */
  if (!cardIssuingConfigured(currency)) {
    return {
      ...base,
      eligible: false,
      code: "ISSUER_NOT_CONFIGURED",
      message: `${currency} cards are temporarily unavailable. Please try again later.`,
    };
  }

  /*
   * ── What only the customer can supply ────────────────────────────────────────
   *
   * Checked BEFORE the issuer record, because this is the one blocker on this screen that waiting
   * cannot resolve. Everything below it is "we are working on it"; this is "we need something from
   * you", and the two must not be confused — a customer told their verification is "being processed"
   * when the real answer is a missing postcode will wait indefinitely and then contact support.
   *
   * The postcode is required by the card issuer and by nothing else in PulsePay. 9PSB asks for no
   * postcode in any payload, so it was never collected, so every customer who onboarded before the
   * field existed has none. They are sent back to the profile step — the single screen that already
   * writes their address — to add one field. Not a re-registration.
   *
   * This applies to naira cards too, since 2026-09-07: the same Swerv customer record backs both
   * currencies, so the same details are needed for either. The wording no longer says "USD".
   */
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
    /*
     * Make "try again shortly" true.
     *
     * The message promised the wait would resolve itself, and nothing was retrying — the
     * registration is enqueued when a tier is APPROVED, so a customer whose approval
     * predated this system, or whose enqueue was lost, waited forever on a screen that
     * said it was in progress. That is the worst kind of error message: it tells the
     * customer to do nothing, and doing nothing never helps.
     *
     * Checking eligibility now enqueues the registration if it is missing. The outbox is
     * idempotent on `(user_id, provider, tier)`, so a customer refreshing the screen
     * cannot queue duplicates, and `enqueueAllApprovedTiers` never throws. Opening the
     * create-card screen is therefore the retry.
     */
    void enqueueAllApprovedTiers(userId, "eligibility_check_self_heal").catch(() => {});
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

  /*
   * A refusal, and only a refusal.
   *
   * This read `record.cardEligible === false` alone, which is not the same question. `card_eligible`
   * is nullable so it can say three things, and `false` is supposed to mean the issuer looked and
   * said no — but `SwervAdapter.createCustomer` was writing `false` for a customer it had only just
   * created, before any KYC had been submitted. Those customers were told:
   *
   *     "Your card verification could not be completed. Please contact support…"
   *
   * That is a dead end offered to somebody who had done nothing wrong and needed only to wait, or
   * to add one missing field. The adapter is fixed to leave it null, but rows written before that
   * fix still hold `false`, and a stored value is not something a customer can be asked to fix.
   *
   * So the verdict now needs the issuer to have actually reached one. `PENDING` and an empty status
   * both mean it has not, whatever `card_eligible` happens to say, and both fall through to the
   * pending branch below — which self-heals by re-enqueueing the sync.
   */
  if (record.cardEligible === false && issuerHasReachedVerdict(record.status)) {
    return { ...withSynced, ...ISSUER_REJECTED };
  }

  // Both "not yet reported" (null) and "submitted but below the issuer's full-KYC
  // bar" land here as pending, because in neither case has the issuer refused.
  if (record.cardEligible !== true || (record.syncedKycTier ?? 0) < requiredTier) {
    /*
     * ── A STORED "unknown" can outlive the reason for it ─────────────────────────
     *
     * `card_eligible` is written only when a sync SUCCEEDS. Nothing revisits a row once its status is
     * `synced`, so a verdict computed by older or buggier logic is permanent — and there is no
     * failure anywhere to attract attention, because every call involved succeeded.
     *
     * That is exactly what happened. `isCardEligible` could not read Swerv's `tier: "TWO"` (it
     * matched digits only), so it returned `undefined` and stored null. Fixing the parser did not
     * help the customers already affected: their tier was synced, so the sync never ran again, and
     * `cardEligibilityFor` went on reporting "we're still verifying your details" to somebody the
     * issuer had already APPROVED. Re-arming the sync row by hand is not a fix for that; it is a fix
     * for one row.
     *
     * So when the record says the required tier WAS delivered and eligibility is still not `true`,
     * the stored verdict is treated as suspect and the customer is re-read from the issuer. That is
     * the narrow case — it cannot fire for someone genuinely mid-verification, whose synced tier is
     * below the bar — and it is the only case where the stored answer contradicts itself: the tier
     * arrived, so the issuer has an opinion, so "unknown" is our failure to record it rather than
     * theirs to give it.
     *
     * Inline rather than fire-and-forget, because the customer is looking at the screen now. A
     * background refresh would mean opening it twice to see the truth, which is the behaviour this
     * whole branch exists to avoid.
     */
    const tierDelivered = (record.syncedKycTier ?? 0) >= requiredTier;
    if (tierDelivered) {
      const refreshed = await refreshIssuerVerdict(userId, provider, record.customerId, currency);
      if (refreshed?.cardEligible === true) {
        return { ...withSynced, eligible: true, code: "ELIGIBLE", message: "Eligible." };
      }
      /*
       * A fresh `false` is held to the same rule as a stored one: it is a refusal only if the issuer
       * has reached a verdict. Swerv answers `PENDING` with no card permission while it is still
       * looking, and reading that as "rejected — contact support" would hand the dead end back to a
       * customer who has done nothing wrong, from the very code written to take it away.
       */
      if (refreshed?.cardEligible === false && issuerHasReachedVerdict(refreshed.status)) {
        return { ...withSynced, ...ISSUER_REJECTED };
      }
      // Still unknown, still looking, or the issuer could not be reached. Fall through to pending.
    }

    /*
     * Self-heal, for the same reason the ISSUER_CUSTOMER_MISSING branch above does it: the customer
     * is looking at a screen that says "being processed", and if nothing is actually processing then
     * that sentence is a lie that never resolves. Opening this screen is the retry.
     *
     * This matters most right after the customer supplies a missing field: the sync that failed for
     * want of a postcode is on a backoff of up to four hours, so without this they would add the
     * postcode and still be told to wait, with no way to tell that their fix had landed.
     */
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
