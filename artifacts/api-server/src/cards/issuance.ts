import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../db.js";
import * as cardAdapter from "../card_provider_adapter.js";
import { cardIssuerName } from "./issuer.js";
import { buildVerifiedProfile } from "./kycSync.js";
import { encryptPii } from "../kyc.js";
import { PaymentError } from "../payment/types/errors.js";
import { emailCardCreated, emailCardCreationFailed } from "./emails.js";
import { isUniqueViolation } from "../idempotency.js";
import { logSecurityEvent } from "../securityTelemetry.js";
import { redactSensitiveAuditString } from "../adminAudit.js";
import { assertNoSecurityRestrictionTx } from "../security/restriction.js";

export const ISSUANCE_RETRY_AFTER_MS = 5_000;
export const ACTIVATION_MAX_ATTEMPTS = 12;
export const ACTIVATION_REVIEW_AFTER_MS = 24 * 60 * 60_000;
const CLAIM_LEASE_MS = 10 * 60_000;
const BATCH_SIZE = 5;
const NOTIFICATION_BATCH_SIZE = 5;
const NOTIFICATION_RETRY_MS = 5 * 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type IssuanceStatus =
  | "QUEUED" | "ISSUING" | "RETRY" | "PROVIDER_ACCEPTED" | "AWAITING_ACTIVATION"
  | "SUCCEEDED" | "REFUND_PENDING" | "REFUNDED" | "OUTCOME_UNKNOWN" | "NEEDS_REVIEW";

export class IssuanceConflictError extends Error {
  constructor(readonly code: "CARD_LIMIT_REACHED" | "CARD_ISSUANCE_IN_PROGRESS" | "IDEMPOTENCY_KEY_REUSED", message: string) {
    super(message);
  }
}

export class IssuanceResolutionError extends Error {
  constructor(
    readonly code:
      | "ISSUANCE_NOT_FOUND"
      | "ISSUANCE_NOT_REVIEWABLE"
      | "ISSUANCE_RESOLUTION_CONFLICT"
      | "PROVIDER_CARD_NOT_FOUND"
      | "PROVIDER_CARD_INVALID"
      | "PROVIDER_CARD_ALREADY_LINKED"
      | "REFUND_ATTESTATION_REQUIRED",
    message: string,
    readonly httpStatus = 409,
  ) {
    super(message);
  }
}

export interface IssuanceResolutionActor {
  id: string;
  email: string;
  role: string;
  staffId?: string | null;
  /** The staff member's name, recorded on the audit line with the staff ID. */
  name?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export function isValidIssuanceId(value: string): boolean {
  return UUID_RE.test(value);
}

type Row = Record<string, unknown>;
function rows(result: unknown): Row[] {
  if (Array.isArray(result)) return result as Row[];
  return ((result as { rows?: Row[] } | undefined)?.rows ?? []);
}

export interface PrepareIssuanceInput {
  userId: string;
  currency: "USD" | "NGN";
  network?: string;
  nameOnCard: string;
  idempotencyKey: string;
  requestFingerprint: string;
  quote: Record<string, unknown>;
  issuanceFeeNgn: number;
  feeLabel: string;
  maxPerCurrency: number;
  walletId: number;
  issuanceUsd: number;
}

/**
 * " · Verve" / " · Mastercard" / " · Visa" for the fee row, so the customer's history can show the
 * card scheme's logo. A naira card is always Verve; a dollar card without a stated network gets none.
 */
export function issuanceNetworkSuffix(currency: string, network?: string | null): string {
  const n = String(network ?? (currency === "NGN" ? "VERVE" : "")).toUpperCase();
  const label = n === "VERVE" ? "Verve" : n === "MASTERCARD" ? "Mastercard" : n === "VISA" ? "Visa" : "";
  return label ? ` · ${label}` : "";
}

export async function prepareCardIssuance(input: PrepareIssuanceInput) {
  const id = randomUUID();
  const placeholderCardId = `ISSUANCE-${id}`;
  try {
    return await db.transaction(async (tx) => {
      const replayResult = await tx.execute(sql`
        SELECT * FROM card_issuance_attempts
         WHERE user_id=${input.userId} AND idempotency_key=${input.idempotencyKey}
         FOR UPDATE
      `);
      const replay = rows(replayResult)[0];
      if (replay) {
        if (String(replay.request_fingerprint) !== input.requestFingerprint) {
          throw new IssuanceConflictError("IDEMPOTENCY_KEY_REUSED", "This idempotency key was used for different card details.");
        }
        return issuanceProjection(replay);
      }

      const countResult = await tx.execute(sql`
        SELECT count(*)::int AS count FROM virtual_cards
         WHERE user_id=${input.userId} AND currency=${input.currency} AND status <> 'terminated'
      `);
      if (Number(rows(countResult)[0]?.count ?? 0) >= input.maxPerCurrency) {
        throw new IssuanceConflictError("CARD_LIMIT_REACHED", `You already have the maximum number of ${input.currency} cards.`);
      }

      // Binding security-restriction check (src/security/): the issuance fee is customer money out.
      await assertNoSecurityRestrictionTx(tx, { userId: input.userId });
      await tx.execute(sql`SELECT id FROM wallets WHERE id=${input.walletId} FOR UPDATE`);
      const debitResult = await tx.execute(sql`
        UPDATE wallets SET balance=balance-${input.issuanceFeeNgn.toFixed(2)}::numeric
         WHERE id=${input.walletId} AND balance>=${input.issuanceFeeNgn.toFixed(2)}::numeric
        RETURNING balance
      `);
      const debit = rows(debitResult)[0];
      if (!debit) throw new IssuanceConflictError("CARD_LIMIT_REACHED", "INSUFFICIENT_BALANCE_FOR_CARD_FEE");
      const after = Number(debit.balance);
      const feeResult = await tx.execute(sql`
        INSERT INTO transactions
          (from_wallet_id,to_wallet_id,amount,type,direction,status,note,available_balance_before,available_balance_after)
        VALUES (${input.walletId},NULL,${input.issuanceFeeNgn.toFixed(2)},'card_issuance_fee','DEBIT','completed',
                ${`${input.currency} card issuance fee (${input.feeLabel})${issuanceNetworkSuffix(input.currency, input.network)}`},
                ${(after + input.issuanceFeeNgn).toFixed(2)},${after.toFixed(2)})
        RETURNING id, wallet_transaction_reference
      `);
      const fee = rows(feeResult)[0]!;

      await tx.execute(sql`
        INSERT INTO card_issuance_attempts
          (id,user_id,provider,currency,network,status,idempotency_key,request_fingerprint,quote,
           issuance_fee_ngn,wallet_id,fee_transaction_id,placeholder_card_id,next_attempt_at,created_at,updated_at)
        VALUES (${id}::uuid,${input.userId},${cardIssuerName(input.currency)},${input.currency},${input.network ?? null},
                'QUEUED',${input.idempotencyKey},${input.requestFingerprint},${JSON.stringify(input.quote)}::jsonb,
                ${input.issuanceFeeNgn.toFixed(2)},${input.walletId},${Number(fee.id)},${placeholderCardId},now(),now(),now())
      `);
      await tx.execute(sql`
        INSERT INTO virtual_cards
          (user_id,card_id,masked_number,card_type,currency,balance,name_on_card,status,sync_status,provider,created_at,updated_at)
        VALUES (${input.userId},${placeholderCardId},'•••• •••• •••• ••••',${input.network ?? "VISA"},${input.currency},
                '0.00',${input.nameOnCard},'pending','PENDING',${cardIssuerName(input.currency)},now(),now())
      `);
      const inserted = await tx.execute(sql`SELECT * FROM card_issuance_attempts WHERE id=${id}::uuid`);
      return { ...issuanceProjection(rows(inserted)[0]!), feeReference: String(fee.wallet_transaction_reference) };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      const existing = await getOpenIssuance(input.userId, input.currency);
      if (existing) throw new IssuanceConflictError("CARD_ISSUANCE_IN_PROGRESS", "A card issuance is already in progress for this currency.");
    }
    throw err;
  }
}

function issuanceProjection(row: Row) {
  const status = String(row.status) as IssuanceStatus;
  const operatorActionRequired = status === "OUTCOME_UNKNOWN" || status === "NEEDS_REVIEW";
  return {
    code: "CARD_ISSUANCE_QUEUED" as const,
    issuanceId: String(row.id),
    status,
    currency: String(row.currency),
    issuanceFeeNgn: Number(row.issuance_fee_ngn),
    retryAfterMs: status === "OUTCOME_UNKNOWN" || status === "NEEDS_REVIEW"
      ? null
      : Math.max(1_000, new Date(String(row.next_attempt_at ?? Date.now() + ISSUANCE_RETRY_AFTER_MS)).getTime() - Date.now()),
    operationalState: {
      operatorActionRequired,
      automaticRetry: !operatorActionRequired && !["SUCCEEDED", "REFUNDED"].includes(status),
      blocksNewIssuance: status === "OUTCOME_UNKNOWN",
      message: status === "OUTCOME_UNKNOWN"
        ? "The issuer outcome is uncertain. No retry or refund will occur until support resolves it."
        : status === "NEEDS_REVIEW"
          ? "This issuance needs support review."
          : null,
    },
    card: {
      cardId: String(row.provider_card_id ?? row.placeholder_card_id),
      currency: String(row.currency), status: status === "SUCCEEDED" ? "active" : "pending",
      maskedNumber: "•••• •••• •••• ••••", nameOnCard: undefined,
    },
  };
}

export async function getIssuanceForOwner(id: string, userId: string) {
  if (!isValidIssuanceId(id)) return null;
  const result = await db.execute(sql`SELECT * FROM card_issuance_attempts WHERE id=${id}::uuid AND user_id=${userId}`);
  const row = rows(result)[0];
  if (!row) return null;
  const cardResult = await db.execute(sql`
    SELECT card_id,masked_number,expiry_month,expiry_year,card_type,currency,balance,name_on_card,status
      FROM virtual_cards WHERE user_id=${userId} AND card_id IN (${String(row.placeholder_card_id)},${String(row.provider_card_id ?? row.placeholder_card_id)}) LIMIT 1
  `);
  return { ...issuanceProjection(row), card: rows(cardResult)[0] ?? issuanceProjection(row).card, lastErrorCode: row.last_error_code ?? null };
}

/** Safe owner-facing metadata attached to pending cards so review state is never hidden. */
export async function issuanceMetadataForOwner(userId: string): Promise<Map<string, Record<string, unknown>>> {
  const result = await db.execute(sql`
    SELECT id,placeholder_card_id,provider_card_id,status,currency,next_attempt_at,last_error_code
      FROM card_issuance_attempts
     WHERE user_id=${userId}
       AND status NOT IN ('SUCCEEDED','REFUNDED')
  `);
  const metadata = new Map<string, Record<string, unknown>>();
  for (const row of rows(result)) {
    const status = String(row.status) as IssuanceStatus;
    const item = {
      issuanceId: String(row.id),
      issuanceStatus: status,
      issuanceOperatorActionRequired: status === "OUTCOME_UNKNOWN" || status === "NEEDS_REVIEW",
      issuanceMessage: status === "OUTCOME_UNKNOWN"
        ? "The issuer outcome is uncertain. Support is reviewing it; no automatic retry or refund will occur."
        : status === "NEEDS_REVIEW"
          ? "This card request is waiting for a support review."
          : "This card request is still processing.",
    };
    metadata.set(String(row.placeholder_card_id), item);
    if (row.provider_card_id) metadata.set(String(row.provider_card_id), item);
  }
  return metadata;
}

/** Discoverable, credential-free operator queue. Never returns PAN, CVV, profile, or provider payloads. */
export async function issuanceReviewQueue(limit = 200) {
  const bounded = Math.min(Math.max(Math.trunc(limit) || 200, 1), 200);
  const result = await db.execute(sql`
    SELECT id,user_id,provider,currency,network,status,issuance_fee_ngn,placeholder_card_id,
           provider_card_id,provider_reference,last_error_code,last_error,provider_called_at,
           provider_accepted_at,created_at,updated_at
      FROM card_issuance_attempts
     WHERE status IN ('OUTCOME_UNKNOWN','NEEDS_REVIEW')
     ORDER BY updated_at ASC
     LIMIT ${bounded}
  `);
  return rows(result).map((row) => ({
    issuanceId: String(row.id),
    userId: String(row.user_id),
    provider: String(row.provider),
    currency: String(row.currency),
    network: row.network ? String(row.network) : null,
    status: String(row.status),
    issuanceFeeNgn: Number(row.issuance_fee_ngn),
    providerCardId: row.provider_card_id ? String(row.provider_card_id) : null,
    providerReference: row.provider_reference ? String(row.provider_reference) : null,
    lastErrorCode: row.last_error_code ? String(row.last_error_code) : null,
    reason: row.last_error ? String(row.last_error).slice(0, 500) : null,
    providerCallStartedAt: row.provider_called_at ?? null,
    providerAcceptedAt: row.provider_accepted_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

async function getOpenIssuance(userId: string, currency: string) {
  const result = await db.execute(sql`SELECT * FROM card_issuance_attempts WHERE user_id=${userId} AND currency=${currency} AND status NOT IN ('SUCCEEDED','REFUNDED','NEEDS_REVIEW') LIMIT 1`);
  return rows(result)[0];
}

export interface IssuanceDrainStats { considered: number; succeeded: number; awaiting: number; refunded: number; unknown: number; }
export async function drainCardIssuanceAttempts(): Promise<IssuanceDrainStats> {
  const stats = { considered: 0, succeeded: 0, awaiting: 0, refunded: 0, unknown: 0 };
  const token = randomUUID();
  const claimedResult = await db.execute(sql`
    WITH candidates AS (
      SELECT id FROM card_issuance_attempts
       WHERE ((status IN ('QUEUED','RETRY','AWAITING_ACTIVATION','REFUND_PENDING') AND next_attempt_at<=now())
          OR (status='ISSUING' AND lease_expires_at<=now()))
       ORDER BY next_attempt_at,created_at FOR UPDATE SKIP LOCKED LIMIT ${BATCH_SIZE}
    )
    UPDATE card_issuance_attempts a SET
      status=CASE WHEN a.status='REFUND_PENDING' THEN 'REFUND_PENDING' WHEN a.status='AWAITING_ACTIVATION' THEN 'AWAITING_ACTIVATION' ELSE 'ISSUING' END,
      claim_token=${token}::uuid,lease_expires_at=${new Date(Date.now() + CLAIM_LEASE_MS)},updated_at=now()
    FROM candidates c WHERE a.id=c.id
    RETURNING a.*
  `);
  const claimed = rows(claimedResult);
  stats.considered = claimed.length;
  for (const attempt of claimed) {
    const id = String(attempt.id);
    try {
      if (String(attempt.status) === "REFUND_PENDING") {
        if (await refundExactlyOnce(id, token, String(attempt.last_error ?? "issuer refusal"))) stats.refunded++;
      } else if (String(attempt.status) === "AWAITING_ACTIVATION") {
        if (activationReviewDue(attempt)) {
          await markNeedsReview(id, token, "ISSUER_ACTIVATION_REVIEW_REQUIRED", "issuer card did not activate within the bounded review window");
          continue;
        }
        const card = await cardAdapter.getCard(String(attempt.provider_card_id), String(attempt.currency) as "USD" | "NGN", String(attempt.provider));
        if (card?.status === "active") {
          await finishSuccess(id, token, card);
          stats.succeeded++;
        } else if (card?.status === "frozen" || card?.status === "terminated") {
          await markNeedsReview(id, token, "ISSUER_CARD_NOT_ACTIVE", `issuer returned terminal non-active card status ${card.status}`);
        } else {
          await releaseAwaiting(id, token, "issuer card is not active yet"); stats.awaiting++;
        }
      } else if (attempt.provider_called_at && !attempt.provider_card_id) {
        await markUnknown(id, token, "worker lease expired after provider call; outcome cannot be retried safely"); stats.unknown++;
      } else {
        const profile = await buildVerifiedProfile(String(attempt.user_id), 2);
        if (!profile.ok) {
          await queueRefund(id, token, `verified profile unavailable: ${profile.refusal}`);
          if (await refundExactlyOnce(id, token, profile.detail)) stats.refunded++;
          continue;
        }
        const callFence = rows(await db.execute(sql`
          UPDATE card_issuance_attempts
             SET provider_called_at=COALESCE(provider_called_at,now()),
                 lease_expires_at=${new Date(Date.now() + CLAIM_LEASE_MS)},updated_at=now()
           WHERE id=${id}::uuid AND status='ISSUING' AND claim_token=${token}::uuid
          RETURNING id
        `));
        if (callFence.length === 0) throw new Error("STALE_ISSUANCE_CLAIM_BEFORE_PROVIDER_CALL");
        let card;
        try {
          card = await cardAdapter.createCard({
            userId: String(attempt.user_id), currency: String(attempt.currency) as "USD" | "NGN",
            nameOnCard: await nameForPlaceholder(String(attempt.placeholder_card_id)),
            network: attempt.network ? String(attempt.network) : undefined,
            issuedBy: String(attempt.provider),
            cardholder: { phone: profile.profile.phone, documentType: profile.profile.documentType, documentNumber: profile.profile.documentNumber },
          });
        } catch (err) {
          if (isAmbiguous(err)) {
            await markUnknown(id, token, err instanceof Error ? err.message : String(err)); stats.unknown++;
          } else {
            await queueRefund(id, token, err instanceof Error ? err.message : String(err));
            if (await refundExactlyOnce(id, token, err instanceof Error ? err.message : String(err))) stats.refunded++;
          }
          continue;
        }
        await persistProviderCard(id, token, attempt, card);
        if (card.status === "pending") stats.awaiting++;
        else { await sendCompletionEmail(id); stats.succeeded++; }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (String(attempt.status) === "AWAITING_ACTIVATION") {
        // The provider card ID is known, so another read is safe. Keep the bounded
        // activation state instead of misclassifying a transient GET/DB failure as
        // an ambiguous create outcome.
        await releaseAwaiting(id, token, `activation check failed: ${reason}`).catch(() => {});
        stats.awaiting++;
      } else {
        await markWorkerFailure(id, token, reason);
        stats.unknown++;
      }
    }
  }
  await sendPendingNotifications();
  return stats;
}

function activationReviewDue(attempt: Row): boolean {
  return Number(attempt.attempts ?? 0) >= ACTIVATION_MAX_ATTEMPTS
    || (!!attempt.activation_review_after && new Date(String(attempt.activation_review_after)).getTime() <= Date.now());
}

async function sendPendingNotifications() {
  const pending = rows(await db.execute(sql`
    SELECT id,status FROM card_issuance_attempts
     WHERE ((status='SUCCEEDED' AND completion_email_sent_at IS NULL)
         OR (status='REFUNDED' AND refund_email_queued_at IS NULL))
       AND COALESCE(notification_next_attempt_at,completed_at,created_at)<=now()
     ORDER BY COALESCE(notification_next_attempt_at,completed_at,created_at) LIMIT ${NOTIFICATION_BATCH_SIZE}
  `));
  for (const row of pending) {
    const send = String(row.status) === "REFUNDED" ? sendRefundEmail : sendCompletionEmail;
    await send(String(row.id)).catch(() => {});
  }
}

function isAmbiguous(err: unknown) {
  return err instanceof PaymentError && (err.code === "TIMEOUT" || err.code === "PROVIDER_UNAVAILABLE" || err.code === "INDETERMINATE_OUTCOME");
}
function isDurablyQueued(outcome: { queued: boolean; duplicate: boolean }): boolean {
  return outcome.queued || outcome.duplicate;
}
async function nameForPlaceholder(cardId: string): Promise<string> {
  const result = await db.execute(sql`SELECT name_on_card FROM virtual_cards WHERE card_id=${cardId}`);
  return String(rows(result)[0]?.name_on_card ?? "PULSEPAY USER");
}
async function persistProviderCard(id: string, token: string, attempt: Row, card: cardAdapter.CardProviderResult) {
  await db.transaction(async (tx) => {
    const liveClaim = rows(await tx.execute(sql`SELECT status,claim_token FROM card_issuance_attempts WHERE id=${id}::uuid FOR UPDATE`))[0];
    if (!liveClaim || String(liveClaim.status) !== "ISSUING" || String(liveClaim.claim_token) !== token) throw new Error("STALE_ISSUANCE_CLAIM");
    await tx.execute(sql`UPDATE card_issuance_attempts SET status='PROVIDER_ACCEPTED',provider_card_id=${card.cardId},provider_reference=${card.providerRef ?? card.cardId},provider_accepted_at=now(),updated_at=now() WHERE id=${id}::uuid AND claim_token=${token}::uuid`);
    await tx.execute(sql`
      UPDATE virtual_cards SET card_id=${card.cardId},masked_number=${card.maskedNumber},full_card_number_encrypted=${card.fullCardNumber ? encryptPii(card.fullCardNumber) : null},
        expiry_month=${card.expiryMonth},expiry_year=${card.expiryYear},card_type=${card.cardType},currency=${card.currency},balance=${String(card.balance)},
        status=${card.status},sync_status=${card.status === "pending" ? "PENDING" : "CONFIRMED"},provider=${String(attempt.provider)},updated_at=now()
      WHERE user_id=${String(attempt.user_id)} AND card_id=${String(attempt.placeholder_card_id)}
    `);
    const quote = (attempt.quote ?? {}) as Record<string, unknown>;
    const cardAmount = String(attempt.currency) === "USD" ? -Number(quote.issuanceUsd ?? 0) : -Number(attempt.issuance_fee_ngn);
    const baseRate = quote.baseRate == null ? null : Number(quote.baseRate);
    await tx.execute(sql`
      INSERT INTO card_transactions(card_id,user_id,amount,currency,type,status,description,provider_name,provider_reference,provider_event_type,source_amount_ngn,fx_rate,fx_base_rate,fx_markup_rate,fx_spread_ngn)
      VALUES (${card.cardId},${String(attempt.user_id)},${cardAmount.toFixed(4)},${String(attempt.currency)},'FEE','SUCCESS','Card issuance fee',${String(attempt.provider)},${id},'ISSUANCE',${String(attempt.issuance_fee_ngn)},${baseRate?.toFixed(4) ?? null},${baseRate?.toFixed(4) ?? null},${baseRate === null ? null : "0.000000"},${baseRate === null ? null : "0.00"})
      ON CONFLICT (provider_reference) WHERE provider_event_type='ISSUANCE' DO NOTHING
    `);
    const pending = card.status === "pending";
    await tx.execute(sql`UPDATE card_issuance_attempts SET status=${pending ? "AWAITING_ACTIVATION" : "SUCCEEDED"},completed_at=${pending ? null : new Date()},activation_review_after=${pending ? new Date(Date.now() + ACTIVATION_REVIEW_AFTER_MS) : null},next_attempt_at=${new Date(Date.now() + ISSUANCE_RETRY_AFTER_MS)},claim_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=${id}::uuid AND claim_token=${token}::uuid`);
  });
}
async function finishSuccess(id: string, token: string, card: NonNullable<Awaited<ReturnType<typeof cardAdapter.getCard>>>) {
  await db.transaction(async (tx) => {
    const attempt = rows(await tx.execute(sql`SELECT * FROM card_issuance_attempts WHERE id=${id}::uuid FOR UPDATE`))[0];
    if (!attempt || String(attempt.status) !== "AWAITING_ACTIVATION" || String(attempt.claim_token) !== token) throw new Error("STALE_ISSUANCE_CLAIM");
    await tx.execute(sql`UPDATE virtual_cards SET status='active',sync_status='CONFIRMED',masked_number=COALESCE(${card.maskedNumber ?? null},masked_number),expiry_month=COALESCE(${card.expiryMonth ?? null},expiry_month),expiry_year=COALESCE(${card.expiryYear ?? null},expiry_year),card_type=COALESCE(${card.cardType ?? null},card_type),full_card_number_encrypted=COALESCE(${card.fullCardNumber ? encryptPii(card.fullCardNumber) : null},full_card_number_encrypted),updated_at=now() WHERE user_id=${String(attempt.user_id)} AND card_id=${String(attempt.provider_card_id)}`);
    await tx.execute(sql`UPDATE card_issuance_attempts SET status='SUCCEEDED',completed_at=now(),claim_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=${id}::uuid AND claim_token=${token}::uuid`);
  });
  await sendCompletionEmail(id);
}
async function markNeedsReview(id: string, token: string, code: string, reason: string) {
  await db.execute(sql`UPDATE card_issuance_attempts SET status='NEEDS_REVIEW',last_error_code=${code},last_error=${reason},completed_at=now(),claim_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=${id}::uuid AND claim_token=${token}::uuid`);
}
async function releaseAwaiting(id: string, token: string, reason: string) {
  await db.execute(sql`UPDATE card_issuance_attempts SET attempts=attempts+1,next_attempt_at=${new Date(Date.now()+60_000)},last_error=${reason},claim_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=${id}::uuid AND claim_token=${token}::uuid`);
}
async function queueRefund(id: string, token: string, reason: string) {
  await db.execute(sql`UPDATE card_issuance_attempts SET status='REFUND_PENDING',last_error=${reason.slice(0,500)},updated_at=now() WHERE id=${id}::uuid AND claim_token=${token}::uuid`);
}

export const LINK_RESOLUTION_REASON = "PROVIDER_CARD_CONFIRMED" as const;
export const REFUND_RESOLUTION_REASON = "PROVIDER_CONFIRMED_NOT_ISSUED" as const;

function assertResolutionReason(reason: string, expected: string): string {
  const clean = reason.trim();
  if (clean !== expected) {
    throw new IssuanceResolutionError(
      "ISSUANCE_RESOLUTION_CONFLICT",
      `Use the controlled resolution reason ${expected}; free-text evidence and customer PII are not accepted.`,
      400,
    );
  }
  return clean;
}

async function insertAtomicResolutionAudit(
  tx: { execute(query: unknown): Promise<unknown> },
  actor: IssuanceResolutionActor,
  issuanceId: string,
  action: "LINK_PROVIDER_CARD" | "ATTEST_NO_PROVIDER_CARD_AND_REFUND",
  reason: string,
  details: Record<string, unknown>,
) {
  await tx.execute(sql`
    INSERT INTO admin_audit_logs
      (admin_id,admin_staff_id,admin_name,admin_email,admin_role,action,category,target_id,target_type,details,ip_address,user_agent,created_at)
    VALUES (${actor.id},${actor.staffId ?? null},${actor.name ?? null},${actor.email},${actor.role},${`CARD_ISSUANCE_${action}`},'CARDS',
            ${issuanceId},'card_issuance',${JSON.stringify({ reason: redactSensitiveAuditString(reason), ...details })},${actor.ipAddress ?? null},${actor.userAgent ?? null},now())
  `);
}

export async function linkConfirmedProviderCard(args: {
  issuanceId: string;
  providerCardId: string;
  provider?: string;
  reason: string;
  actor: IssuanceResolutionActor;
}) {
  if (!isValidIssuanceId(args.issuanceId)) {
    throw new IssuanceResolutionError("ISSUANCE_NOT_FOUND", "Card issuance not found.", 404);
  }
  const providerCardId = args.providerCardId.trim();
  if (!providerCardId || providerCardId.length > 200 || /\s/.test(providerCardId)
    || /^\d{12,19}$/.test(providerCardId) || /\b(?:\d[ -]?){13,19}\b/.test(providerCardId)) {
    throw new IssuanceResolutionError("PROVIDER_CARD_INVALID", "A valid non-PAN provider card identifier is required.", 400);
  }
  const reason = assertResolutionReason(args.reason, LINK_RESOLUTION_REASON);
  const preview = rows(await db.execute(sql`
    SELECT a.user_id,a.provider,a.currency,a.status,a.provider_card_id,a.resolution_action,v.name_on_card
      FROM card_issuance_attempts a
      LEFT JOIN virtual_cards v ON v.user_id=a.user_id AND v.card_id=a.placeholder_card_id
     WHERE a.id=${args.issuanceId}::uuid
  `))[0];
  if (!preview) throw new IssuanceResolutionError("ISSUANCE_NOT_FOUND", "Card issuance not found.", 404);
  if (args.provider && args.provider.trim().toLowerCase() !== String(preview.provider).toLowerCase()) {
    throw new IssuanceResolutionError("PROVIDER_CARD_INVALID", "The provider does not match this issuance.", 422);
  }
  if (preview.resolution_action === "LINK_PROVIDER_CARD" && String(preview.provider_card_id) === providerCardId
    && String(preview.status) !== "NEEDS_REVIEW") {
    return getIssuanceForOwner(args.issuanceId, String(preview.user_id));
  }
  if (!["OUTCOME_UNKNOWN", "NEEDS_REVIEW"].includes(String(preview.status))) {
    throw new IssuanceResolutionError("ISSUANCE_NOT_REVIEWABLE", "This issuance is no longer waiting for operator review.");
  }

  // This is a read-only provider lookup. We never retry the ambiguous POST /cards.
  const card = await cardAdapter.getCard(providerCardId, String(preview.currency) as "USD" | "NGN", String(preview.provider));
  if (!card) throw new IssuanceResolutionError("PROVIDER_CARD_NOT_FOUND", "The provider did not return that card.", 422);
  if (card.cardId && card.cardId !== providerCardId) {
    throw new IssuanceResolutionError("PROVIDER_CARD_INVALID", "The provider returned a different card identifier.", 422);
  }
  if (card.currency && card.currency.toUpperCase() !== String(preview.currency).toUpperCase()) {
    throw new IssuanceResolutionError("PROVIDER_CARD_INVALID", "The provider card currency does not match this issuance.", 422);
  }
  const expectedName = String(preview.name_on_card ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const providerName = String(card.nameOnCard ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (expectedName && providerName && expectedName !== providerName) {
    throw new IssuanceResolutionError("PROVIDER_CARD_INVALID", "The provider cardholder name does not match this issuance.", 422);
  }
  if (!["active", "pending"].includes(String(card.status))) {
    throw new IssuanceResolutionError("PROVIDER_CARD_INVALID", "Only an active or pending provider card can settle issuance review.", 422);
  }

  const ownerId = await db.transaction(async (tx) => {
    const locked = rows(await tx.execute(sql`SELECT * FROM card_issuance_attempts WHERE id=${args.issuanceId}::uuid FOR UPDATE`))[0];
    if (!locked) throw new IssuanceResolutionError("ISSUANCE_NOT_FOUND", "Card issuance not found.", 404);
    const refreshingPriorLink = locked.resolution_action === "LINK_PROVIDER_CARD"
      && String(locked.provider_card_id) === providerCardId
      && String(locked.status) === "NEEDS_REVIEW";
    if (locked.resolution_action === "LINK_PROVIDER_CARD" && String(locked.provider_card_id) === providerCardId && !refreshingPriorLink) {
      return String(locked.user_id);
    }
    if ((!refreshingPriorLink && locked.resolution_action) || !["OUTCOME_UNKNOWN", "NEEDS_REVIEW"].includes(String(locked.status))) {
      throw new IssuanceResolutionError("ISSUANCE_RESOLUTION_CONFLICT", "A different resolution already settled this issuance.");
    }
    if (String(locked.provider) !== String(preview.provider) || String(locked.currency) !== String(preview.currency)) {
      throw new IssuanceResolutionError("ISSUANCE_RESOLUTION_CONFLICT", "The issuance changed while the provider card was checked.");
    }
    if (locked.provider_card_id && String(locked.provider_card_id) !== providerCardId) {
      throw new IssuanceResolutionError("ISSUANCE_RESOLUTION_CONFLICT", "This issuance already names a different provider card.");
    }
    const collision = rows(await tx.execute(sql`
      SELECT user_id FROM virtual_cards WHERE card_id=${providerCardId} LIMIT 1
    `))[0];
    if (collision && (String(collision.user_id) !== String(locked.user_id) || !locked.provider_card_id)) {
      throw new IssuanceResolutionError("PROVIDER_CARD_ALREADY_LINKED", "That provider card is already linked to a different local card.");
    }
    const localCardId = locked.provider_card_id ? String(locked.provider_card_id) : String(locked.placeholder_card_id);

    const updatedCards = rows(await tx.execute(sql`
      UPDATE virtual_cards SET card_id=${providerCardId},masked_number=COALESCE(${card.maskedNumber ?? null},masked_number),
        full_card_number_encrypted=COALESCE(${card.fullCardNumber ? encryptPii(card.fullCardNumber) : null},full_card_number_encrypted),
        expiry_month=COALESCE(${card.expiryMonth ?? null},expiry_month),expiry_year=COALESCE(${card.expiryYear ?? null},expiry_year),
        card_type=COALESCE(${card.cardType ?? null},card_type),currency=${String(locked.currency)},balance=COALESCE(${card.balance == null ? null : String(card.balance)},balance),
        status=${String(card.status)},sync_status=${card.status === "active" ? "CONFIRMED" : "PENDING"},provider=${String(locked.provider)},updated_at=now()
      WHERE user_id=${String(locked.user_id)} AND card_id=${localCardId}
      RETURNING id
    `));
    if (updatedCards.length !== 1) {
      throw new IssuanceResolutionError("ISSUANCE_RESOLUTION_CONFLICT", "The local issuance placeholder is missing or ambiguous.");
    }
    const quote = (locked.quote ?? {}) as Record<string, unknown>;
    const amount = String(locked.currency) === "USD" ? -Number(quote.issuanceUsd ?? 0) : -Number(locked.issuance_fee_ngn);
    const baseRate = quote.baseRate == null ? null : Number(quote.baseRate);
    await tx.execute(sql`
      INSERT INTO card_transactions(card_id,user_id,amount,currency,type,status,description,provider_name,provider_reference,provider_event_type,source_amount_ngn,fx_rate,fx_base_rate,fx_markup_rate,fx_spread_ngn)
      VALUES (${providerCardId},${String(locked.user_id)},${amount.toFixed(4)},${String(locked.currency)},'FEE','SUCCESS','Card issuance fee',${String(locked.provider)},${args.issuanceId},'ISSUANCE',${String(locked.issuance_fee_ngn)},${baseRate?.toFixed(4) ?? null},${baseRate?.toFixed(4) ?? null},${baseRate === null ? null : "0.000000"},${baseRate === null ? null : "0.00"})
      ON CONFLICT (provider_reference) WHERE provider_event_type='ISSUANCE' DO NOTHING
    `);
    const active = card.status === "active";
    await tx.execute(sql`
      UPDATE card_issuance_attempts SET provider_card_id=${providerCardId},provider_reference=${providerCardId},
        provider_accepted_at=COALESCE(provider_accepted_at,now()),status=${active ? "SUCCEEDED" : "AWAITING_ACTIVATION"},
        completed_at=${active ? new Date() : null},activation_review_after=${active ? null : new Date(Date.now() + ACTIVATION_REVIEW_AFTER_MS)},
        next_attempt_at=${new Date(Date.now() + ISSUANCE_RETRY_AFTER_MS)},claim_token=NULL,lease_expires_at=NULL,
        resolution_action='LINK_PROVIDER_CARD',resolution_admin_id=${args.actor.id},resolution_reason=${reason},resolution_at=now(),
        last_error_code=NULL,last_error=NULL,updated_at=now()
      WHERE id=${args.issuanceId}::uuid
    `);
    await insertAtomicResolutionAudit(tx, args.actor, args.issuanceId, "LINK_PROVIDER_CARD", reason, {
      result: active ? "SUCCEEDED" : "AWAITING_ACTIVATION",
      provider: String(locked.provider), currency: String(locked.currency),
    });
    return String(locked.user_id);
  });
  await sendPendingNotifications().catch(() => {});
  return getIssuanceForOwner(args.issuanceId, ownerId);
}

export async function approveAttestedIssuanceRefund(args: {
  issuanceId: string;
  providerDidNotIssue: boolean;
  reason: string;
  actor: IssuanceResolutionActor;
}) {
  if (!args.providerDidNotIssue) {
    throw new IssuanceResolutionError("REFUND_ATTESTATION_REQUIRED", "The operator must attest that the provider did not issue a card.", 422);
  }
  if (!isValidIssuanceId(args.issuanceId)) throw new IssuanceResolutionError("ISSUANCE_NOT_FOUND", "Card issuance not found.", 404);
  const reason = assertResolutionReason(args.reason, REFUND_RESOLUTION_REASON);
  const ownerId = await db.transaction(async (tx) => {
    const locked = rows(await tx.execute(sql`SELECT * FROM card_issuance_attempts WHERE id=${args.issuanceId}::uuid FOR UPDATE`))[0];
    if (!locked) throw new IssuanceResolutionError("ISSUANCE_NOT_FOUND", "Card issuance not found.", 404);
    if (locked.resolution_action === "ATTEST_NO_PROVIDER_CARD_AND_REFUND" && locked.refund_transaction_id) return String(locked.user_id);
    if (locked.resolution_action || !["OUTCOME_UNKNOWN", "NEEDS_REVIEW"].includes(String(locked.status))) {
      throw new IssuanceResolutionError("ISSUANCE_RESOLUTION_CONFLICT", "A different resolution already settled this issuance.");
    }
    if (locked.provider_card_id || locked.provider_accepted_at) {
      throw new IssuanceResolutionError("ISSUANCE_RESOLUTION_CONFLICT", "A provider card is already known for this issuance; it must be linked or reconciled, not refunded as unissued.", 422);
    }
    const amount = Number(locked.issuance_fee_ngn);
    const wallet = rows(await tx.execute(sql`UPDATE wallets SET balance=balance+${amount.toFixed(2)}::numeric WHERE id=${Number(locked.wallet_id)} RETURNING balance`))[0];
    if (!wallet) throw new IssuanceResolutionError("ISSUANCE_RESOLUTION_CONFLICT", "The issuance wallet no longer exists.");
    const after = Number(wallet.balance);
    const refund = rows(await tx.execute(sql`
      INSERT INTO transactions(from_wallet_id,to_wallet_id,amount,type,direction,status,note,gateway_transaction_reference,available_balance_before,available_balance_after)
      VALUES (NULL,${Number(locked.wallet_id)},${amount.toFixed(2)},'card_issuance_refund','CREDIT','completed',
              ${`Refund — ${locked.currency} card issuance fee (operator confirmed provider did not issue)`},${`card-issuance-refund:${args.issuanceId}`},
              ${(after-amount).toFixed(2)},${after.toFixed(2)}) RETURNING id
    `))[0];
    const terminatedCards = rows(await tx.execute(sql`
      UPDATE virtual_cards SET status='terminated',sync_status='CONFIRMED',updated_at=now()
       WHERE user_id=${String(locked.user_id)} AND card_id=${String(locked.placeholder_card_id)}
      RETURNING id
    `));
    if (terminatedCards.length !== 1) {
      throw new IssuanceResolutionError("ISSUANCE_RESOLUTION_CONFLICT", "The local issuance placeholder is missing or ambiguous.");
    }
    await tx.execute(sql`
      UPDATE card_issuance_attempts SET status='REFUNDED',refund_transaction_id=${Number(refund.id)},refunded_at=now(),completed_at=now(),
        claim_token=NULL,lease_expires_at=NULL,resolution_action='ATTEST_NO_PROVIDER_CARD_AND_REFUND',resolution_admin_id=${args.actor.id},
        resolution_reason=${reason},resolution_at=now(),last_error_code='ADMIN_CONFIRMED_NOT_ISSUED',last_error=${reason},updated_at=now()
      WHERE id=${args.issuanceId}::uuid
    `);
    await insertAtomicResolutionAudit(tx, args.actor, args.issuanceId, "ATTEST_NO_PROVIDER_CARD_AND_REFUND", reason, {
      result: "REFUNDED", provider: String(locked.provider), currency: String(locked.currency),
    });
    return String(locked.user_id);
  });
  await sendPendingNotifications().catch(() => {});
  return getIssuanceForOwner(args.issuanceId, ownerId);
}

async function refundExactlyOnce(id: string, token: string, reason: string): Promise<boolean> {
  const outcome = await db.transaction(async (tx) => {
    const locked = rows(await tx.execute(sql`SELECT * FROM card_issuance_attempts WHERE id=${id}::uuid FOR UPDATE`))[0];
    if (!locked || locked.refund_transaction_id) return null;
    if (String(locked.status) !== "REFUND_PENDING" || String(locked.claim_token) !== token) throw new Error("STALE_REFUND_CLAIM");
    const amount = Number(locked.issuance_fee_ngn);
    const wallet = rows(await tx.execute(sql`UPDATE wallets SET balance=balance+${amount.toFixed(2)}::numeric WHERE id=${Number(locked.wallet_id)} RETURNING balance`))[0]!;
    const after = Number(wallet.balance);
    const refund = rows(await tx.execute(sql`
      INSERT INTO transactions(from_wallet_id,to_wallet_id,amount,type,direction,status,note,gateway_transaction_reference,available_balance_before,available_balance_after)
      VALUES (NULL,${Number(locked.wallet_id)},${amount.toFixed(2)},'card_issuance_refund','CREDIT','completed',${`Refund — ${locked.currency} card issuance fee (${reason})`},${`card-issuance-refund:${id}`},${(after-amount).toFixed(2)},${after.toFixed(2)}) RETURNING id
    `))[0]!;
    await tx.execute(sql`UPDATE virtual_cards SET status='terminated',sync_status='CONFIRMED',updated_at=now() WHERE user_id=${String(locked.user_id)} AND card_id=${String(locked.placeholder_card_id)}`);
    await tx.execute(sql`UPDATE card_issuance_attempts SET status='REFUNDED',refund_transaction_id=${Number(refund.id)},refunded_at=now(),completed_at=now(),claim_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=${id}::uuid`);
    return true;
  });
  if (!outcome) return false;
  await sendRefundEmail(id);
  return true;
}
async function markUnknown(id: string, token: string, reason: string) {
  const result = await db.execute(sql`UPDATE card_issuance_attempts SET status='OUTCOME_UNKNOWN',last_error_code='PROVIDER_OUTCOME_UNKNOWN',last_error=${reason.slice(0,500)},claim_token=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=${id}::uuid AND claim_token=${token}::uuid RETURNING user_id,provider,currency`);
  const changed = rows(result)[0];
  if (!changed) return;
  console.error(`[CardIssuance] CRITICAL outcome unknown for issuance ${id}; automatic retry/refund disabled pending operator resolution`);
  void logSecurityEvent("card_issuance_outcome_unknown", {
    severity: "critical", userId: String(changed.user_id), endpoint: "cards/issuance",
    details: `Issuance ${id} (${changed.provider}/${changed.currency}) is blocking and requires operator resolution; no automatic retry or refund was attempted.`,
  }).catch(() => {});
}
async function markWorkerFailure(id: string, token: string, reason: string) {
  const result = await db.execute(sql`UPDATE card_issuance_attempts SET
    status=CASE WHEN status='REFUND_PENDING' THEN 'REFUND_PENDING' ELSE 'OUTCOME_UNKNOWN' END,
    last_error_code=CASE WHEN status='REFUND_PENDING' THEN 'REFUND_RETRY' ELSE 'WORKER_OUTCOME_UNKNOWN' END,
    last_error=${reason.slice(0,500)},attempts=attempts+1,next_attempt_at=${new Date(Date.now()+60_000)},claim_token=NULL,lease_expires_at=NULL,updated_at=now()
    WHERE id=${id}::uuid AND claim_token=${token}::uuid RETURNING user_id,provider,currency,status`);
  const changed = rows(result)[0];
  if (changed && String(changed.status) === "OUTCOME_UNKNOWN") {
    console.error(`[CardIssuance] CRITICAL worker outcome unknown for issuance ${id}; operator resolution required`);
    void logSecurityEvent("card_issuance_outcome_unknown", {
      severity: "critical", userId: String(changed.user_id), endpoint: "cards/issuance",
      details: `Issuance ${id} (${changed.provider}/${changed.currency}) requires operator resolution; no automatic retry or refund was attempted.`,
    }).catch(() => {});
  }
}
async function sendCompletionEmail(id: string) {
  const attempt = rows(await db.execute(sql`SELECT * FROM card_issuance_attempts WHERE id=${id}::uuid`))[0];
  if (!attempt || attempt.completion_email_sent_at || !attempt.provider_card_id) return;
  const card = rows(await db.execute(sql`SELECT masked_number,balance FROM virtual_cards WHERE card_id=${String(attempt.provider_card_id)}`))[0];
  const outcome = await emailCardCreated({ userId:String(attempt.user_id),cardId:String(attempt.provider_card_id),maskedNumber:card?.masked_number ? String(card.masked_number) : null,currency:String(attempt.currency),initialBalanceUsd:Number(card?.balance ?? 0),feeNgn:Number(attempt.issuance_fee_ngn) });
  if (!isDurablyQueued(outcome)) {
    await deferNotification(id);
    return;
  }
  await db.execute(sql`UPDATE card_issuance_attempts SET completion_email_sent_at=COALESCE(completion_email_sent_at,now()),notification_next_attempt_at=NULL,updated_at=now() WHERE id=${id}::uuid`);
}
async function sendRefundEmail(id: string) {
  const attempt = rows(await db.execute(sql`
    SELECT a.*,w.balance AS wallet_balance FROM card_issuance_attempts a
    JOIN wallets w ON w.id=a.wallet_id WHERE a.id=${id}::uuid
  `))[0];
  if (!attempt || String(attempt.status) !== "REFUNDED" || attempt.refund_email_queued_at) return;
  const outcome = await emailCardCreationFailed({
    userId:String(attempt.user_id),attemptRef:id,refundedNgn:Number(attempt.issuance_fee_ngn),
    newBalanceNgn:Number(attempt.wallet_balance),reason:attempt.last_error ? String(attempt.last_error) : undefined,
  });
  if (!isDurablyQueued(outcome)) {
    await deferNotification(id);
    return;
  }
  await db.execute(sql`UPDATE card_issuance_attempts SET refund_email_queued_at=COALESCE(refund_email_queued_at,now()),notification_next_attempt_at=NULL,updated_at=now() WHERE id=${id}::uuid`);
}
async function deferNotification(id: string) {
  await db.execute(sql`UPDATE card_issuance_attempts SET notification_attempts=notification_attempts+1,notification_next_attempt_at=${new Date(Date.now() + NOTIFICATION_RETRY_MS)},updated_at=now() WHERE id=${id}::uuid`);
}
