/**
 * Swerv webhook handler.
 *
 * Order: authenticate on the raw bytes (the HMAC covers them), parse, claim the event key, process,
 * record the outcome. The claim comes before processing: the unique `card_webhook_events.event_key`
 * index lets exactly one concurrent delivery through.
 *
 * No customer wallet is credited or debited here; card movements go to `card_transactions` and
 * balances come from the provider's figure. Lifecycle events go through `reconcileCard`, which reads
 * the issuer's record (Swerv's sample payload status is a placeholder). Never use `lifecycle.transition`
 * here, as it would send a new instruction to the provider.
 */

import { createHash } from "node:crypto";

import type { Request, Response } from "express";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "../db.js";
import { virtualCards, cardTransactions, webhookLogs, users } from "@workspace/db";
import { paymentConfig } from "../payment/config/PaymentConfig.js";
import {
  deriveSwervEventKey,
  redactSwervPayload,
  verifySwervWebhook,
  type SwervEventIdentity,
} from "../payment/adapters/swerv/webhookEvents.js";
import {
  isFundingCategory,
  isSwervWithdrawalCategory,
  mapSwervFundingStatus,
  mapSwervTransactionStatus,
  mapSwervTransactionType,
} from "../payment/adapters/swerv/status.js";
import { fromWireAmount, readSwervAmount } from "../payment/adapters/swerv/amounts.js";
import { chargeCardId, isBusinessWalletCharge } from "../payment/adapters/swerv/chargeEvent.js";
import type {
  SwervCardChargeEventData,
  SwervCardTransactionEventData,
  SwervCardUpdatedEventData,
  SwervContactlessActivationEventData,
  SwervWebhookEnvelope,
} from "../payment/adapters/swerv/types.js";
import { reconcileCard } from "../cards/lifecycle.js";
import { confirmFailureBillable, recordCardFailure } from "../cards/failures.js";
import { emailCardSpend } from "../cards/emails.js";
import { formatMoney } from "../moneyFormat.js";
import { notifyUser } from "../notifications/notifyUser.js";
import { parseMerchantDescriptor } from "../cards/merchantDescriptor.js";
import { recordMerchantSighting } from "../cards/merchantService.js";
import { classifyRecurring } from "../cards/recurringCharge.js";
import {
  observeFundingTransaction,
  fundingProviderIdentity,
  isTerminalFundingStatus,
} from "../cards/fundingTransactionIdentity.js";
import * as cardWithdrawal from "../cards/withdrawal.js";
import * as cardAdapter from "../card_provider_adapter.js";
import { encryptPii } from "../kyc.js";
import { PaymentError } from "../payment/types/errors.js";
import { PaymentProviderFactory } from "../payment/PaymentProviderFactory.js";
import {
  findUserByProviderCustomerId,
  saveProviderCustomer,
} from "../payment/providerCustomers.js";
import { logSecurityEvent, getClientIp } from "../securityTelemetry.js";

const PROVIDER = "swerv";

/** Outcome recorded on the claimed `card_webhook_events` row. */
/**
 * `ignored`: not ours, or nothing to do. `deferred`: ours, but the card row has not committed yet.
 * A creation-funding event can arrive milliseconds before our own INSERT commits.
 */
type ProcessStatus = "processed" | "ignored" | "failed" | "deferred";

/**
 * Retry budget for a deferred event: ten attempts, 30 seconds apart. After that, an unknown card most
 * likely belongs to another environment sharing this Swerv business, so the event is ignored.
 */
export const DEFERRED_EVENT_MAX_ATTEMPTS = 10;
export const DEFERRED_EVENT_RETRY_SECONDS = 30;

/** The note recorded on a deferral, in one place so the sweep can recognise its own rows. */
export const deferredNote = (cardId: string, eventName: string): string =>
  `card ${cardId} is not in virtual_cards YET — ${eventName} parked for replay`;

export interface SwervWebhookResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Express handler for `POST /api/webhooks/swerv`.
 *
 * Unauthenticated deliveries get 401. Authenticated ones get 2xx even for duplicates and bad payloads,
 * since Swerv retries non-2xx and a bad payload fails the same way every time. Infrastructure
 * failures answer 503 so Swerv redelivers.
 */
export async function handleSwervWebhook(req: Request, res: Response): Promise<void> {
  const rawBody = (req as Request & { rawBody?: Buffer | string }).rawBody;
  const headers = req.headers as unknown as Record<string, unknown>;
  const body = (req.body ?? {}) as SwervWebhookEnvelope;
  const eventName = typeof body.event === "string" ? body.event : undefined;

  // Authenticate on the raw bytes before trusting anything in the body.
  const auth = verifySwervWebhook({
    headers,
    rawBody,
    eventName,
    sharedSecret: paymentConfig.swerv.webhookSecret,
    signingKey: paymentConfig.swerv.webhookSigningKey,
  });

  /*
   * Write a `webhook_logs` receipt before acting on authentication, so rejected deliveries are
   * visible to operators too (`card_webhook_events` is only written after auth). Keyed by a payload
   * digest so a retry maps to the same row (see `unreferencedRef` in PsbInboundWebhook.ts).
   */
  const receiptRef =
    typeof (body as any)?.data?.reference === "string" && (body as any).data.reference
      ? String((body as any).data.reference)
      : `unref:swerv:${createHash("sha256")
          .update(JSON.stringify(body ?? {}))
          .digest("hex")
          .slice(0, 32)}`;
  let receiptId: number | null = null;
  try {
    const [row] = await db
      .insert(webhookLogs)
      .values({
        provider: "swerv",
        eventRef: `receipt_${receiptRef}`,
        eventType: (eventName ?? "unknown").slice(0, 120),
        status: "received",
      })
      .returning({ id: webhookLogs.id });
    receiptId = row?.id ?? null;
  } catch {
    /* duplicate receipt: a retry we already logged */
  }
  const markReceipt = async (status: string) => {
    if (!receiptId) return;
    await db.update(webhookLogs).set({ status }).where(eq(webhookLogs.id, receiptId)).catch(() => {});
  };

  if (!auth.ok) {
    console.warn(`[Swerv Webhook] rejected: ${auth.reason}`);
    await markReceipt(auth.code === "NOT_CONFIGURED" ? "rejected_no_secret" : "rejected_bad_auth");
    /*
     * Log as a security event so probes reach the alert path. A missing secret is logged as
     * `webhook_secret_missing`, which coalesces over 24 hours, so Swerv's retries do not exhaust
     * the email quota.
     */
    const configGap = auth.code === "NOT_CONFIGURED";
    logSecurityEvent(configGap ? "webhook_secret_missing" : "webhook_signature_fail", {
      ipAddress: getClientIp(req),
      endpoint: "/api/webhooks/swerv",
      details: configGap
        ? `Swerv webhooks are being rejected because ${auth.reason}. Every event Swerv ` +
          `sends is being dropped until it is set — card settlements and status changes ` +
          `are not arriving. Set it in the deployment environment.`
        : `Swerv webhook rejected: ${auth.reason}`,
    }).catch(() => {});
    res.status(401).json({ message: "Invalid webhook authentication" });
    return;
  }

  await markReceipt("auth_ok");

  if (!eventName) {
    /*
     * Authenticated but no event name. Answer 200 (a retry will not add the field) but record and
     * alert, since this is how an issuer-side rename of the field would show up.
     */
    await markReceipt("ignored_no_event");
    console.error(
      `[Swerv Webhook] authenticated delivery with NO event name — acked and dropped. ` +
        `keys=[${Object.keys((body ?? {}) as object).join(",")}]`,
    );
    logSecurityEvent("webhook_authenticated_but_unhandled", {
      ipAddress: getClientIp(req),
      endpoint: "/api/webhooks/swerv",
      details:
        `The card issuer sent an AUTHENTICATED webhook carrying no \`event\` field, so there was ` +
        `nothing to dispatch on and it was discarded. Top-level keys: ` +
        `[${Object.keys((body ?? {}) as object).join(", ")}]. If this is firing, card events are ` +
        `being lost — compare the payload against the issuer's documentation, since a renamed or ` +
        `relocated event field would look exactly like this.`,
    }).catch(() => {});
    res.status(200).json({ ok: true, ignored: "no event name" });
    return;
  }

  const identity = deriveSwervEventKey({ envelope: body, headers, rawBody });

  /*
   * A failed claim is an infrastructure failure (database down, or `runSwervMigrations` failed at
   * boot), so answer 503 and let Swerv retry rather than acking an unrecorded event.
   */
  let claimed: boolean;
  try {
    claimed = await claimEvent(identity, eventName, body, auth.ok);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[Swerv Webhook] could not record ${eventName} (${identity.eventKey}) — ` +
        `asking Swerv to retry: ${message}`,
    );
    res.status(503).json({ message: "Could not record the event; please retry." });
    return;
  }

  if (!claimed) {
    console.log(`[Swerv Webhook] duplicate ${eventName} (${identity.eventKey}) ignored`);
    res.status(200).json({ ok: true, duplicate: true });
    return;
  }

  try {
    const outcome = await processSwervEvent(eventName, body);
    await finishEvent(identity.eventKey, outcome.status, outcome.note);
    res.status(200).json({ ok: true, event: eventName, result: outcome.status });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const retryable = isRetryableProcessingFailure(err);
    console.error(
      `[Swerv Webhook] processing ${eventName} failed (retryable=${retryable}): ${message}`,
    );

    if (retryable) {
      /*
       * Release the claim so Swerv's retry is not answered as a duplicate. There is no other
       * replay route for `card_webhook_events`.
       */
      await releaseClaim(identity.eventKey).catch((releaseErr) => {
        console.error(
          `[Swerv Webhook] could not release the claim on ${identity.eventKey}: ` +
            `${releaseErr instanceof Error ? releaseErr.message : String(releaseErr)}`,
        );
      });
      res.status(503).json({ message: "Temporary failure processing the event; please retry." });
      return;
    }

    // Not retryable: the payload will fail the same way every time, so record it and ack.
    await finishEvent(identity.eventKey, "failed", message).catch(() => {});
    res.status(200).json({ ok: true, event: eventName, result: "failed" });
  }
}

/**
 * Whether a processing failure is worth another delivery: infrastructure failures are, data
 * failures are not. `PaymentError.retryable` is trusted for provider errors.
 */
function isRetryableProcessingFailure(err: unknown): boolean {
  if (err instanceof PaymentError) return err.retryable;

  /*
   * Retryable Postgres codes: 42703/42P01 (unfinished migration), 57P01/57P03 (shutdown, cannot
   * connect now), 53300 (too many connections), 08006/08003 (connection failures).
   */
  const RETRYABLE_PG_CODES = new Set([
    "42703",
    "42P01",
    "57P01",
    "57P03",
    "53300",
    "08006",
    "08003",
  ]);

  // Drizzle puts the pg error on `cause`, so walk the cause chain for the code.
  let current: unknown = err;
  for (let depth = 0; current && depth < 5; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && RETRYABLE_PG_CODES.has(code)) return true;

    const message = current instanceof Error ? current.message : "";
    if (/econnrefused|econnreset|etimedout|connection terminated|connection closed|timeout/i.test(message)) {
      return true;
    }
    if (/does not exist/i.test(message) && /relation|column/i.test(message)) return true;

    current = (current as { cause?: unknown }).cause;
  }

  return false;
}

/**
 * Insert the event key in one statement, returning false when it already existed.
 *
 * The payload is stored redacted: `card.contactless.activation` carries an activation code that is a
 * bearer credential.
 */
async function claimEvent(
  identity: SwervEventIdentity,
  eventName: string,
  payload: SwervWebhookEnvelope,
  signatureVerified: boolean,
): Promise<boolean> {
  const redacted = JSON.stringify(redactSwervPayload(payload));
  const result = await db.execute(sql`
    INSERT INTO card_webhook_events
      (event_key, event_type, card_id, provider, raw_payload, signature_verified, process_status, received_at)
    VALUES
      (${identity.eventKey}, ${eventName}, ${identity.cardId ?? null}, ${PROVIDER},
       ${redacted}::jsonb, ${signatureVerified}, 'received', now())
    ON CONFLICT (event_key) DO NOTHING
    RETURNING id
  `);
  return rowCount(result) > 0;
}

/**
 * Delete a claim so the event can be delivered again. Only for retryable failures; deleting keeps
 * the duplicate check to a single question.
 */
async function releaseClaim(eventKey: string): Promise<void> {
  await db.execute(sql`DELETE FROM card_webhook_events WHERE event_key = ${eventKey}`);
}

/**
 * Mark a claimed event row with its processing outcome. `deferred` also schedules the replay and
 * leaves `processed_at` NULL so parked events are not reported as finished.
 */
export async function finishEvent(
  eventKey: string,
  status: ProcessStatus,
  note?: string,
): Promise<void> {
  if (status === "deferred") {
    await db.execute(sql`
      UPDATE card_webhook_events
      SET process_status = 'deferred',
          process_error = ${note ? note.slice(0, 500) : null},
          next_attempt_at = now() + (${DEFERRED_EVENT_RETRY_SECONDS} || ' seconds')::interval,
          processed_at = NULL
      WHERE event_key = ${eventKey}
    `);
    return;
  }
  await db.execute(sql`
    UPDATE card_webhook_events
    SET process_status = ${status},
        process_error = ${note ? note.slice(0, 500) : null},
        processed_at = now()
    WHERE event_key = ${eventKey}
  `);
}

interface ProcessOutcome {
  status: ProcessStatus;
  note?: string;
}

/**
 * Dispatch one authenticated, de-duplicated Swerv event.
 *
 * Exported for tests, which drive it directly rather than through Express.
 */
export async function processSwervEvent(
  eventName: string,
  envelope: SwervWebhookEnvelope,
): Promise<ProcessOutcome> {
  switch (eventName) {
    case "card.created":
    case "card.freezed":
    case "card.unfreezed":
    case "card.terminated":
      return handleCardStateEvent(eventName, envelope);

    case "card.updated":
      return handleCardUpdated(envelope);

    case "card.transaction":
      return handleCardTransaction(envelope);

    case "card.charges":
      return handleCardCharge(envelope);

    /*
     * Issuance failed. Reconcile like the other state events so the card does not stay pending
     * forever; `reconcileCard` handles a card that does not exist at the provider.
     */
    case "card.created.failed":
      return handleCardStateEvent(eventName, envelope);

    /*
     * Authorisation fires before `card.transaction` settles. The ledger moves on settlement only,
     * otherwise settled spends would double-count and reversed ones would leave phantom charges.
     * Logged so support can see whether an authorisation reached us.
     */
    case "card.authorization": {
      const authData = (envelope.data ?? {}) as { id?: string; card_id?: string; status?: string };
      console.log(
        `[Swerv Webhook] card.authorization for ${authData.card_id ?? authData.id ?? "unknown card"} ` +
          `status=${authData.status ?? "unstated"} — recorded on settlement, not here`,
      );
      return { status: "ignored", note: "authorisation acknowledged; the ledger moves on settlement" };
    }

    case "card.contactless.activation": {
      /*
       * One-time code for adding the card to Apple Pay / Google Pay. Sent only to the owner's
       * registered email and phone; never stored, returned or logged. The owner is resolved from
       * `customer_id`, not the payload's `email`, so a spoofed email cannot redirect the code.
       */
      const activation = (envelope.data ?? {}) as SwervContactlessActivationEventData;
      const code = typeof activation.activation_code === "string" ? activation.activation_code.trim() : "";
      const customerId = typeof activation.customer_id === "string" ? activation.customer_id.trim() : "";
      if (!code || !customerId) {
        console.log("[Swerv Webhook] contactless activation missing code or customer — acknowledged");
        return { status: "ignored", note: "contactless activation missing code or customer" };
      }
      const delivered = await deliverCardActivationCode(customerId, code);
      // Never log the code.
      console.log(
        `[Swerv Webhook] contactless activation ${delivered ? "delivered to the card owner" : "acknowledged (owner not resolvable)"}`,
      );
      return delivered
        ? { status: "processed", note: "contactless activation code delivered to the card owner" }
        : { status: "ignored", note: "contactless activation for unknown customer" };
    }

    default:
      // Any Swerv `customer.*` event can change card eligibility, so they share one handler.
      if (eventName.startsWith("customer.")) {
        return handleCustomerEvent(eventName, envelope);
      }
      console.log(`[Swerv Webhook] no handler for ${eventName}`);
      return { status: "ignored", note: `unhandled event ${eventName}` };
  }
}

/**
 * Card state events. Delegates to the reconciler because the payload status is unreliable
 * (Swerv's documented sample carries `"status": "STATUS"`).
 */
async function handleCardStateEvent(
  eventName: string,
  envelope: SwervWebhookEnvelope,
): Promise<ProcessOutcome> {
  const data = (envelope.data ?? {}) as { id?: string; card_id?: string };
  const providerCardId = data.card_id ?? data.id;
  if (!providerCardId) {
    return { status: "ignored", note: "event carried no card id" };
  }

  const found = await locateLocalCard(providerCardId);
  if (found.miss) {
    /*
     * Defer when absent: `card.created` can arrive before our INSERT commits, and dropping it would
     * skip `backfillCardDetails`.
     */
    if (found.miss === "ABSENT") {
      console.warn(`[Swerv Webhook] ${eventName} for card ${providerCardId} not yet persisted — deferring`);
    }
    return missOutcome(found.miss, providerCardId, eventName);
  }
  const card = found.card;

  // `card.created` is when card details become readable, so backfill a pending placeholder
  // before reconciling.
  let backfilled = "";
  if (eventName === "card.created") {
    backfilled = await backfillCardDetails(providerCardId, card);
  }

  const outcome = await reconcileCard(providerCardId);
  console.log(
    `[Swerv Webhook] ${eventName} reconciled ${providerCardId}: ` +
      `${outcome.result} (local=${outcome.localStatus})`,
  );
  return {
    status: "processed",
    note: `reconciled: ${outcome.result} → ${outcome.localStatus}${backfilled}`,
  };
}

/**
 * `customer.*`: Swerv's KYC verdict. A customer stays `ISSUER_KYC_PENDING` (no cards) until it
 * arrives. The customer is re-read from the provider, so a forged event cannot grant eligibility.
 */
/**
 * Deliver a wallet-activation code to the card owner's registered email and phone only.
 *
 * The code is a bearer credential: never persist, return or log it. The in-app nudge carries no code
 * because that row is stored. Copy never names the issuer or SMS vendor (white-label). Best-effort and
 * never throws; the issuer emails the customer itself as a fallback.
 */
async function deliverCardActivationCode(customerId: string, code: string): Promise<boolean> {
  try {
    const userId = await findUserByProviderCustomerId(PROVIDER, customerId);
    if (!userId) return false;

    const [u] = await db
      .select({ email: users.email, phone: users.phone, firstName: users.firstName })
      .from(users)
      .where(eq(users.id, userId));

    // In-app nudge without the code, since this row is stored.
    void notifyUser({
      userId,
      title: "Card verification code sent",
      body: "Enter the code we just sent you to add your card to Apple Pay or Google Pay.",
      type: "info",
      category: "SECURITY",
      iconType: "card",
      channelId: "security",
      data: { url: "/cards" },
      dedupeKey: `card-wallet-activation:${userId}:${Date.now()}`,
    });

    if (u?.email) {
      const { sendEmail, cardWalletActivationEmailHtml } = await import("../email.js");
      await sendEmail({
        to: u.email,
        subject: "Your card verification code",
        html: cardWalletActivationEmailHtml(u.firstName || "there", code),
      }).catch(() => {});
    }

    if (u?.phone) {
      const { sendSms, smsCardActivation } = await import("../sms.js");
      await sendSms(u.phone, smsCardActivation(code)).catch(() => {});
    }
    return true;
  } catch {
    // Must never fail the webhook; the issuer emails the customer as a fallback. Do not log the code.
    return false;
  }
}

async function handleCustomerEvent(
  eventName: string,
  envelope: SwervWebhookEnvelope,
): Promise<ProcessOutcome> {
  const data = (envelope.data ?? {}) as { id?: string; customer_id?: string };
  const providerCustomerId = data.customer_id ?? data.id;
  if (!providerCustomerId) {
    return { status: "ignored", note: "customer event carried no customer id" };
  }

  const userId = await findUserByProviderCustomerId(PROVIDER, providerCustomerId);
  if (!userId) {
    // May belong to another environment sharing the Swerv business, or be created outside PulsePay.
    console.warn(`[Swerv Webhook] ${eventName} for unknown customer ${providerCustomerId}`);
    return { status: "ignored", note: `customer ${providerCustomerId} is not mapped to a user` };
  }

  const issuer = PaymentProviderFactory.getProvider(PROVIDER);
  const customer = await issuer.getCustomer(providerCustomerId);

  await saveProviderCustomer({
    userId,
    provider: PROVIDER,
    customerId: customer.customerId,
    status: customer.status,
    tier: customer.providerTier ?? null,
    cardEligible: customer.cardEligible ?? null,
  });
  const { settleCardKycVerdict } = await import("../cards/kycSync.js");
  await settleCardKycVerdict({
    userId,
    provider: PROVIDER,
    status: customer.status,
    cardEligible: customer.cardEligible,
  });

  console.log(
    `[Swerv Webhook] ${eventName} → user ${userId} customer status ${customer.status}, ` +
      `cardEligible=${customer.cardEligible ?? "unknown"}`,
  );
  return {
    status: "processed",
    note: `${eventName}: status ${customer.status}, cardEligible ${customer.cardEligible ?? "unknown"}`,
  };
}

/**
 * Fill in card details missing when the card was first persisted.
 *
 * Swerv's `POST /cards` returns only `{ card_id, message }`, so an async issuance is stored with a
 * placeholder mask, no expiry and no PAN, and nothing else replaces them. Only empty fields are
 * written. The PAN is encrypted with `encryptPii`; the CVV is never stored (PCI DSS).
 */
async function backfillCardDetails(
  providerCardId: string,
  card: { currency?: string | null; provider?: string | null; maskedNumber?: string | null; expiryMonth?: string | null; fullCardNumberEncrypted?: string | null },
): Promise<string> {
  const needsMask = !card.maskedNumber || card.maskedNumber.replace(/\D/g, "").length < 4;
  const needsExpiry = !card.expiryMonth;
  const needsPan = !card.fullCardNumberEncrypted;
  if (!needsMask && !needsExpiry && !needsPan) return "";

  const live = await cardAdapter.getCard(
    providerCardId,
    (card.currency === "NGN" ? "NGN" : "USD") as "USD" | "NGN",
    card.provider ?? null,
  );
  // `getCard` returns null on error. Try again later; never write placeholders.
  if (!live) return " (details still unavailable)";

  const patch: Record<string, unknown> = {};
  if (needsMask && live.maskedNumber) patch.maskedNumber = live.maskedNumber;
  if (needsExpiry && live.expiryMonth && live.expiryYear) {
    patch.expiryMonth = live.expiryMonth;
    patch.expiryYear = live.expiryYear;
  }
  if (needsPan && live.fullCardNumber) {
    patch.fullCardNumberEncrypted = encryptPii(live.fullCardNumber);
  }
  if (Object.keys(patch).length === 0) return " (issuer returned no new details)";

  patch.updatedAt = new Date();
  await db.update(virtualCards).set(patch).where(eq(virtualCards.cardId, providerCardId));

  // Field names only, never card data.
  return ` (backfilled: ${Object.keys(patch).filter((k) => k !== "updatedAt").join(", ")})`;
}

/**
 * The moment a provider event describes, for ordering deliveries. An undated event counts as newest,
 * because it cannot be shown to be stale and discarding a real balance is worse.
 */
function providerEventTime(raw: string | null | undefined): Date {
  if (!raw) return new Date();
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/**
 * `card.updated`: fires on funding, freeze and unfreeze.
 *
 * Copies the provider's balance onto the local card. Not a ledger movement; the matching
 * `card.transaction` (`category: FUNDING`) records that.
 */
async function handleCardUpdated(envelope: SwervWebhookEnvelope): Promise<ProcessOutcome> {
  const data = (envelope.data ?? {}) as SwervCardUpdatedEventData;
  const providerCardId = data.id;
  if (!providerCardId) return { status: "ignored", note: "event carried no card id" };

  const found = await locateLocalCard(providerCardId);
  // Defer when absent: this event carries the issuer's authoritative balance.
  if (found.miss) return missOutcome(found.miss, providerCardId, "card.updated");
  const card = found.card;

  if (typeof data.balance !== "number") {
    return { status: "ignored", note: "card.updated carried no numeric balance" };
  }

  const currency = (card.currency ?? "USD").toUpperCase();
  const balance = fromWireAmount(data.balance, currency);

  /*
   * Guarded on the event's own time so a late delivery cannot roll the balance back. Swerv sends
   * `card.updated` and `card.transaction` in no guaranteed order. `>=` because both events for one
   * movement can share a timestamp.
   */
  const eventAt = providerEventTime(data.updated_at);
  const [applied] = await db
    .update(virtualCards)
    .set({
      balance: balance.toFixed(2),
      providerStatus: data.status ?? null,
      statusSyncedAt: new Date(),
      balanceSyncedAt: eventAt,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(virtualCards.cardId, providerCardId),
        or(isNull(virtualCards.balanceSyncedAt), lte(virtualCards.balanceSyncedAt, eventAt)),
      ),
    )
    .returning({ id: virtualCards.id });

  if (!applied) {
    // Logged: a steady stream of stale events points to provider replays or a clock problem.
    console.warn(
      `[Swerv Webhook] card.updated for ${providerCardId} describes ${eventAt.toISOString()}, ` +
        `which is older than the balance already stored — ignored`,
    );
    return { status: "ignored", note: `stale balance event (${eventAt.toISOString()})` };
  }

  console.log(`[Swerv Webhook] card.updated set ${providerCardId} balance to ${balance} ${currency}`);
  return { status: "processed", note: `balance := ${balance} ${currency}` };
}

/**
 * `card.transaction`: a card movement (spend, funding, withdrawal, reversal), written to the card's
 * own ledger `card_transactions`. No wallet is touched. Status goes through the mapper so Swerv's
 * `REVERSE` is stored as `REVERSED`.
 */
async function handleCardTransaction(envelope: SwervWebhookEnvelope): Promise<ProcessOutcome> {
  const data = (envelope.data ?? {}) as SwervCardTransactionEventData;
  const providerCardId = data.card_id ?? data.id;
  if (!providerCardId) return { status: "ignored", note: "event carried no card id" };

  const found = await locateLocalCard(providerCardId);
  /*
   * Defer when the card row is absent: this event writes the ledger, and ignoring it loses a real
   * money movement. A card belonging to another issuer is still ignored (see `missOutcome`).
   */
  if (found.miss) return missOutcome(found.miss, providerCardId, "card.transaction");
  const card = found.card;

  const currency = (data.currency ?? card.currency ?? "USD").toUpperCase();
  const amount = fromWireAmount(data.amount, currency);
  const type = mapSwervTransactionType(data.type, data.category);
  const fundingEvent = isFundingCategory(data.category);
  const status = fundingEvent
    ? mapSwervFundingStatus(data.status)
    : mapSwervTransactionStatus(data.status);

  // Swerv confirmed `transaction_id` is the unique id; `reference` is kept for reconciliation.
  const providerTxnId = data.transaction_id || data.reference || data.id || null;
  const providerRef = data.reference || data.transaction_id || data.id || null;

  /*
   * A withdrawal settlement for one of our pending withdrawals is handled by the withdrawal module
   * (credits the naira wallet, settles its PENDING row). Done before the insert and balance update
   * below, which would otherwise double-count.
   */
  if (isSwervWithdrawalCategory(data.category)) {
    const settled = await settlePendingWithdrawal({
      providerCardId,
      amount,
      status,
      rawType: data.type,
      /*
       * Only `transaction_id`, not the `providerTxnId` fallback chain. Swerv documents it as the
       * match for the withdraw response's `transaction.id`; a fallback could confirm the wrong
       * withdrawal. Null falls back to the card-and-amount match.
       */
      providerTransactionId: data.transaction_id ?? null,
      providerRef,
      reason:
        (data as { reason?: string; description?: string }).reason ??
        (data as { description?: string }).description ??
        data.status,
    });
    if (settled) return settled;
    // No pending withdrawal matched (made outside PulsePay or already resolved). Record it as an
    // ordinary card movement.
  }

  /*
   * Funding identity is `transaction_id` only; `reference` is evidence, never queried. Without a
   * `transaction_id` the observation is kept as its own row, with no guessing to dedupe it.
   */
  const fundingIdentity = fundingEvent
    ? fundingProviderIdentity({
        providerName: PROVIDER,
        providerTransactionId: data.transaction_id ?? null,
        providerReference: data.reference ?? null,
      })
    : null;

  /*
   * `merchantName` keeps Swerv's value verbatim as the dispute record. The cleaned display name lives
   * on `card_merchants` keyed by `merchantKey`, so one label fix applies to all past transactions.
   */
  const rawMerchant = data.merchant_name?.trim() || null;
  const parsedMerchant = parseMerchantDescriptor(rawMerchant);

  // `pulsepay-web` renders `description`, and non-merchant rows have nothing else to show.
  const descriptionParts = [rawMerchant, data.category ? `(${data.category})` : undefined].filter(
    Boolean,
  );

  /*
   * Store the provider category verbatim plus a derived recurring verdict (see
   * cards/recurringCharge.ts). `classifyRecurring` never throws, so it cannot block the insert.
   */
  const providerCategory = data.category?.trim() || null;
  const recurring = classifyRecurring({
    providerCategory,
    mcc: data.merchant_mcc,
    merchantKey: parsedMerchant.key,
  });

  const transactionValues = {
    cardId: providerCardId,
    userId: card.userId,
    amount: amount.toFixed(4),
    currency,
    type,
    status,
    description: descriptionParts.join(" ") || "Card transaction",
    providerRef,
    merchantName: rawMerchant,
    merchantKey: parsedMerchant.key,
    merchantMcc: data.merchant_mcc?.trim() || null,
    merchantMid: data.merchant_mid?.trim() || null,
    merchantCity: data.merchant_city?.trim() || null,
    merchantCountry: data.merchant_country?.trim() || null,
    providerCategory,
    isRecurring: recurring.isRecurring,
    recurringReason: recurring.reason,
  };

  /* Funding is inserted together with its balance application below. */
  if (!fundingIdentity) {
    await db.insert(cardTransactions).values(transactionValues);
  }

  /*
   * Register the merchant for logo lookup, after the insert. `recordMerchantSighting` swallows its
   * own errors. Requires both a key and a label so descriptors like "POS 1234567 LAGOS" do not
   * create junk catalogue entries.
   */
  if (parsedMerchant.key && parsedMerchant.label) {
    await recordMerchantSighting({
      key: parsedMerchant.key,
      label: parsedMerchant.label,
      descriptor: rawMerchant,
      mcc: data.merchant_mcc?.trim() || null,
    });
  }

  /*
   * Keep the card balance in step with the issuer; `cards/withdrawal.ts` validates withdrawals
   * against it.
   *
   * Use the payload's `card_balance` (issuer balance after this transaction) as an absolute write.
   * Adding the amount double-counts, because `card.updated` sets the same balance absolutely within
   * milliseconds. The relative `GREATEST(0, balance + delta)` is a fallback only when `card_balance`
   * is missing, and only for settled movements.
   */
  /*
   * Declined or failed: `cards/failures.ts` classifies the reason, charges the customer fee only if
   * Swerv confirmed it charged for this transaction, and counts eligible billable failures towards
   * the protective freeze. Idempotent on Swerv's transaction id.
   */
  if (status === "DECLINED" || status === "FAILED") {
    const failure = await recordCardFailure({
      cardId: providerCardId,
      provider: PROVIDER,
      // Swerv's transaction id is the idempotency key; the fallbacks keep id-less events deduped.
      providerEventKey:
        providerTxnId || `${providerCardId}:${data.updated_at ?? ""}`,
      // Lets a card.charges event that names the reference promote this failure to billable.
      providerReference: data.reference ?? null,
      providerReason:
        (data as { reason?: string; description?: string; report_message?: string }).reason ??
        (data as { description?: string }).description ??
        (data as { report_message?: string }).report_message ??
        data.status,
      amount,
      currency,
      merchantName: data.merchant_name,
      // What Swerv reports it charged. Absent or zero means no customer fee.
      providerCharges:
        typeof data.charges === "number" ? fromWireAmount(data.charges, currency) : null,
    });
    if (failure) {
      console.log(
        `[Swerv Webhook] failure on ${providerCardId}: ${failure.category}/${failure.billability} ` +
          `recorded=${failure.recorded} fee=${failure.feeChargedUsd ?? 0} frozen=${failure.frozen}`,
      );
    }
  }

  const settles = status === "SUCCESS" || status === "REVERSED";
  // Same conversion as `card.updated` uses for `data.balance`, so both reports of the balance agree.
  const issuerBalance =
    typeof data.card_balance === "number" && Number.isFinite(data.card_balance)
      ? fromWireAmount(data.card_balance, currency)
      : null;

  const applyCardBalance = async (dtx: any): Promise<boolean> => {
    if (issuerBalance !== null) {
      // Same stale-write guard as `card.updated`.
      const eventAt = providerEventTime(data.updated_at ?? data.created_at);
      const [applied] = await dtx
        .update(virtualCards)
        .set({
          balance: issuerBalance.toFixed(2),
          statusSyncedAt: new Date(),
          balanceSyncedAt: eventAt,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(virtualCards.cardId, providerCardId),
            or(isNull(virtualCards.balanceSyncedAt), lte(virtualCards.balanceSyncedAt, eventAt)),
          ),
        )
        .returning({ id: virtualCards.id });
      if (!applied) {
        console.warn(
          `[Swerv Webhook] card.transaction balance for ${providerCardId} describes ` +
            `${eventAt.toISOString()}, older than the balance already stored — balance not changed`,
        );
      }
      return Boolean(applied);
    } else if (settles && amount > 0) {
      // A reversal of a debit returns money to the card; a plain credit adds to it.
      const direction = type === "CREDIT" || status === "REVERSED" ? 1 : -1;
      const delta = (direction * amount).toFixed(2);
      const [applied] = await dtx
        .update(virtualCards)
        .set({
          balance: sql`GREATEST(0, ${virtualCards.balance} + ${delta}::numeric)`,
          statusSyncedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(virtualCards.cardId, providerCardId))
        .returning({ id: virtualCards.id });
      return Boolean(applied);
    }
    return false;
  };

  const applyFundingReversalBalance = async (
    dtx: any,
    persistedFundingAmount: string | null,
  ): Promise<boolean> => {
    if (issuerBalance !== null) return applyCardBalance(dtx);

    const fundingAmount = Number(persistedFundingAmount);
    if (!Number.isFinite(fundingAmount) || fundingAmount <= 0) {
      throw new Error("Claimed funding reversal has no valid persisted funding amount");
    }
    const [applied] = await dtx
      .update(virtualCards)
      .set({
        balance: sql`GREATEST(0, ${virtualCards.balance} - ${fundingAmount.toFixed(2)}::numeric)`,
        statusSyncedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(virtualCards.cardId, providerCardId))
      .returning({ id: virtualCards.id });
    if (!applied) throw new Error("Claimed funding reversal could not update its card balance");
    return true;
  };

  if (fundingIdentity) {
    const fundingLog = await db.transaction(async (tx) => {
      const observed = await observeFundingTransaction(tx, fundingIdentity, transactionValues);
      let balanceSynchronized = false;
      if (observed.reversalApplicationClaimed) {
        /* The reversal claim and this balance write commit or roll back together. */
        balanceSynchronized = await applyFundingReversalBalance(tx, observed.reversalAmount);
      } else if (observed.balanceApplicationClaimed) {
        balanceSynchronized = await applyCardBalance(tx);
      } else if (
        status !== "REVERSED" &&
        fundingIdentity.providerTransactionId &&
        issuerBalance !== null &&
        isTerminalFundingStatus(status)
      ) {
        /*
         * Identified terminal failures may still sync the issuer snapshot. REVERSED may only change
         * the balance after claiming reversal of a prior application.
         */
        balanceSynchronized = await applyCardBalance(tx);
      }
      return { ...observed, balanceSynchronized };
    });

    if (status !== "SUCCESS") {
      const reversalNote = fundingLog.reversalApplicationClaimed
        ? issuerBalance !== null
          ? "issuer balance snapshot applied under the exactly-once reversal claim"
          : "prior funding credit removed under the exactly-once reversal claim"
        : null;
      return {
        status: "processed",
        note: reversalNote
          ? `funding ${providerTxnId ?? "without transaction id"} observed as ${status}; ${reversalNote}`
          : fundingLog.balanceSynchronized
            ? `funding ${providerTxnId ?? "without transaction id"} observed as ${status}; ` +
              "issuer balance snapshot synchronized without claiming a successful top-up"
            : `funding ${providerTxnId ?? "without transaction id"} observed as ${status}; ` +
              "successful top-up not applied",
      };
    }
    if (!fundingLog.balanceApplicationClaimed) {
      return {
        status: "processed",
        note:
          !fundingIdentity.providerTransactionId
            ? "unidentified funding success recorded as pending for reconciliation; balance application withheld"
            : `funding ${providerTxnId} balance was already applied — not double-counted`,
      };
    }
  } else {
    await applyCardBalance(db);
  }

  /*
   * Fraud alert for a settled merchant charge (SUCCESS + DEBIT only; other cases have their own
   * notices or returned earlier). Not awaited, so a slow mail host cannot fail the webhook and
   * cause a money event to be redelivered.
   */
  if (status === "SUCCESS" && type === "DEBIT" && amount > 0) {
    // Cleaned label if available, otherwise the raw acquirer string, which beats an empty merchant.
    const merchant = parsedMerchant.label ?? rawMerchant;
    // One dedupe key for both channels, from the provider transaction id, so a redelivery does not
    // alert twice.
    const eventKey = providerTxnId || `${providerCardId}:${data.updated_at ?? ""}`;

    void emailCardSpend({
      userId: card.userId,
      cardId: providerCardId,
      // Use the event's currency; NGN cards must not be shown in dollars.
      amount,
      currency,
      merchant,
      reference: providerRef ?? providerTxnId ?? "—",
      providerEventKey: eventKey,
    });

    /*
     * Push as well as email, because a push reaches the customer within minutes. Fired after the
     * balance write and outside any transaction so it cannot fail a settled debit.
     */
    void notifyUser({
      userId: card.userId,
      title: "Card payment",
      body:
        // The event's currency, so the customer can match the figure.
        `${formatMoney(amount, currency)} was charged at ${merchant || "an online merchant"}. ` +
        /* Plain conditional instruction rather than a question. */
        `If you did not authorise this payment, freeze your card immediately.`,
      type: "warning",
      category: "MONEY",
      iconType: "card",
      // Max-importance channel for a possible fraud alert.
      channelId: "transactions",
      data: { url: "/cards" },
      dedupeKey: `card-spend:${eventKey}`,
    });
  }

  console.log(
    `[Swerv Webhook] card.transaction recorded ${type}/${status} ` +
      `${amount} ${currency} on ${providerCardId} (ref=${providerRef ?? "none"})`,
  );
  return { status: "processed", note: `${type}/${status} ${amount} ${currency}` };
}

/**
 * Resolve a pending PulsePay withdrawal from Swerv's settling event. Returns null if the event
 * matches no withdrawal we authorised.
 *
 * The wallet is credited here because `POST /cards/{id}/withdraw` only answers `{ message }`, so
 * this event is the first confirmation the funds moved. Failed withdrawals skip `recordCardFailure`:
 * the customer is not charged a decline fee for our own instruction.
 */
async function settlePendingWithdrawal(args: {
  providerCardId: string;
  amount: number;
  status: string;
  /** Swerv's raw `type`. Confirmation requires DEBIT. */
  rawType?: string | null;
  /**
   * Swerv's `transaction_id`. For a WITHDRAW settlement it matches the `transaction.id` from the
   * withdraw call, which we store at authorisation, so it is the exact correlation key.
   */
  providerTransactionId: string | null;
  providerRef: string | null;
  reason?: string | null;
}): Promise<ProcessOutcome | null> {
  const { providerCardId, amount, status, providerRef } = args;

  // A reversal matches a confirmed withdrawal by reference; there is no pending row.
  if (status === "REVERSED") {
    const confirmed = providerRef
      ? await cardWithdrawal.findConfirmedWithdrawalByProviderRef(PROVIDER, providerRef)
      : null;
    if (!confirmed) return null;
    const result = await cardWithdrawal.reverseConfirmedWithdrawal({
      withdrawalId: confirmed.id,
      reason: args.reason || "Reversed by issuer",
      providerRef,
    });
    console.warn(
      `[Swerv Webhook] withdrawal ${confirmed.id} on ${providerCardId} reversed by Swerv` +
        (result.shortfallNgn ? ` — ₦${result.shortfallNgn} clawback could not be taken` : ""),
    );
    return {
      status: "processed",
      note: `withdrawal ${confirmed.id} reversed${result.shortfallNgn ? " with a shortfall" : ""}`,
    };
  }

  const match = await cardWithdrawal.matchPendingWithdrawal({
    cardId: providerCardId,
    amount,
    providerTransactionId: args.providerTransactionId,
  });
  if (!match.matched) {
    if (match.reason === "AMOUNT_EXCEEDS_EXPECTED") {
      // More came back than went out. Leave the withdrawal pending so the sweeper escalates it.
      return {
        status: "processed",
        note: `WITHDRAW settlement amount ${amount} exceeds the pending withdrawal — left for review`,
      };
    }
    if (match.reason === "PROVIDER_TRANSACTION_MISMATCH") {
      /*
       * The pending withdrawal belongs to a different issuer transaction. Not retryable; leave it
       * pending so the sweeper escalates it for a human to decide.
       */
      return {
        status: "processed",
        note: `WITHDRAW settlement named a different issuer transaction than the pending withdrawal — left for review`,
      };
    }
    return null;
  }
  const pending = match.row;

  if (status === "SUCCESS") {
    /*
     * Swerv's confirmation is `category: WITHDRAW`, `status: COMPLETED`, `type: DEBIT`. Check the
     * raw type, since `mapSwervTransactionType` maps every WITHDRAW to DEBIT.
     */
    const rawType = (args.rawType ?? "").trim().toUpperCase();
    if (rawType && rawType !== "DEBIT") {
      console.error(
        `[Swerv Webhook] WITHDRAW/COMPLETED on ${providerCardId} carried type=${rawType}, not ` +
          `DEBIT. Not confirming withdrawal ${pending.id} — leaving it for review.`,
      );
      return {
        status: "processed",
        note: `WITHDRAW settlement had type ${rawType}, not DEBIT — left for review`,
      };
    }

    const result = await cardWithdrawal.confirmWithdrawal({
      withdrawalId: pending.id,
      providerRef,
      // Net of Swerv's withdrawal fee. For reconciliation only; does not change the payout.
      providerSettledAmount: amount,
    });
    if (!result.ok) {
      /*
       * The credit rolled back and the withdrawal is still PENDING. Throw a retryable error so the
       * claim is released and Swerv redelivers.
       */
      throw new Error(
        `could not credit the wallet for confirmed withdrawal ${pending.id} — connection terminated`,
      );
    }
    console.log(
      `[Swerv Webhook] withdrawal ${pending.id} on ${providerCardId} confirmed — ` +
        `₦${result.amountNgn ?? 0} credited`,
    );
    return {
      status: "processed",
      note: result.alreadyConfirmed
        ? `withdrawal ${pending.id} was already confirmed`
        : `withdrawal ${pending.id} confirmed, ₦${result.amountNgn} credited`,
    };
  }

  if (status === "DECLINED" || status === "FAILED") {
    await cardWithdrawal.failWithdrawal({
      withdrawalId: pending.id,
      reason: args.reason || `Swerv reported ${status}`,
    });
    console.warn(
      `[Swerv Webhook] withdrawal ${pending.id} on ${providerCardId} refused by Swerv — ` +
        `hold released`,
    );
    return { status: "processed", note: `withdrawal ${pending.id} failed, hold released` };
  }

  // PENDING or unrecognised status: leave the withdrawal unchanged.
  console.log(
    `[Swerv Webhook] withdrawal ${pending.id} on ${providerCardId} still ${status} — no change`,
  );
  return { status: "processed", note: `withdrawal ${pending.id} still ${status}` };
}

/**
 * `card.charges`: a fee Swerv took from the business wallet because the card could not cover it.
 * Recorded as a `FEE` row for reconciliation; not passed on to the customer (a pricing decision).
 */
async function handleCardCharge(envelope: SwervWebhookEnvelope): Promise<ProcessOutcome> {
  const data = (envelope.data ?? {}) as SwervCardChargeEventData;

  /*
   * Swerv nests the card as `data.card.id`; `data.id` is the fee transaction id (`txn_…`) and must
   * never be used as a card id. `chargeCardId` also accepts a flat `card_id`.
   */
  const providerCardId = chargeCardId(data);
  if (!providerCardId) {
    // Logged as an error: an unattributed charge is a cost we pay without recording it.
    console.error(
      `[Swerv Webhook] card.charges carried no card id — keys present: ${Object.keys(data).join(", ")}`,
    );
    return { status: "ignored", note: "event carried no card id" };
  }

  const found = await locateLocalCard(providerCardId);
  // Defer when absent, same race as `card.transaction`.
  if (found.miss) return missOutcome(found.miss, providerCardId, "card.charges");
  const card = found.card;

  // Swerv's sample charge has no `currency`, so fall back to the card's.
  const currency = (data.currency ?? card.currency ?? "USD").toUpperCase();

  /*
   * `readSwervAmount`, not `fromWireAmount`: Swerv's sample sends `"amount": 0.3`, and a fractional
   * value must be major units, not ÷100. See amounts.ts.
   */
  // Swerv documents this event as business-wallet fees only, so warn on any other funding source.
  if (!isBusinessWalletCharge(data)) {
    console.warn(
      `[Swerv Webhook] card.charges arrived with funding_source=${data.funding_source} — the docs ` +
        `say this event is only emitted for BUSINESS_WALLET fees. Recorded as a provider cost anyway.`,
    );
  }

  const read = readSwervAmount(data.amount, currency);
  const amount = read.major;
  if (read.inferred) {
    console.warn(
      `[Swerv Webhook] card.charges amount ${read.raw} is fractional, so it was read as ` +
        `${currency} ${amount} (major units) rather than divided by 100. See amounts.ts.`,
    );
  }

  await db.insert(cardTransactions).values({
    cardId: providerCardId,
    userId: card.userId,
    amount: amount.toFixed(4),
    currency,
    type: "FEE",
    status: mapSwervTransactionStatus(data.status ?? "COMPLETED"),
    // Keep the raw wire amount so rows can be recomputed if the unit rule turns out wrong.
    description: `Provider charge: ${data.charge_type ?? "unspecified"}` +
      (data.funding_source ? ` (from ${data.funding_source})` : "") +
      (read.raw !== null ? ` [wire ${read.raw} read as ${read.unit}]` : ""),
    providerRef: data.reference || data.id || null,
  });

  /*
   * A decline fee can mark an earlier failure billable only if it names that failure. Swerv's
   * `card.charges` currently has no originating transaction id (its `reference`/`id` are the fee
   * transaction), and Swerv says card id, merchant and time are not a causal match. Swerv plans to
   * add one; this branch handles it when it arrives.
   */
  if ((data.charge_type ?? "").trim().toUpperCase() === "CARD_DECLINE_FEE") {
    /*
     * Only a field that explicitly names the source transaction may promote a failure. Guessing
     * from `transaction_id`/`reference`/`id` could charge a customer for someone else's decline.
     */
    const sourceTransactionId =
      data.source_transaction_id ||
      data.origin_transaction_id ||
      data.originating_transaction_id ||
      data.source_reference ||
      null;

    if (sourceTransactionId) {
      const promoted = await confirmFailureBillable({
        provider: PROVIDER,
        providerEventKey: sourceTransactionId,
        chargeAmount: amount,
      });
      console.log(
        `[Swerv Webhook] decline fee names source transaction ${sourceTransactionId} — ` +
          `promoted=${promoted.promoted} frozen=${promoted.frozen}`,
      );
    } else {
      /*
       * Logged so the volume of unattributable fees shows in reconciliation. Only the customer fee
       * is withheld; the repeated-failure freeze counts `UNKNOWN` declines directly (see
       * `countsTowardsProtection` in declineReasons.ts).
       */
      console.warn(
        `[Swerv Webhook] CARD_DECLINE_FEE of ${amount} ${currency} on card ${providerCardId} ` +
          `carries no originating transaction id, so it cannot be attributed to a specific ` +
          `decline. Recorded as a provider cost; no customer fee charged. Known Swerv payload ` +
          `gap they have said they intend to close.`,
      );
    }
  }

  console.log(
    `[Swerv Webhook] card.charges recorded ${data.charge_type} ${amount} ${currency} on ${providerCardId}`,
  );
  return { status: "processed", note: `fee ${data.charge_type}: ${amount} ${currency}` };
}

/**
 * Look up a card by the issuer's card id, confirming it is a Swerv card so a Swerv event cannot
 * change another issuer's row. A null `provider` (older rows) is accepted.
 */
async function findLocalCard(providerCardId: string) {
  return (await locateLocalCard(providerCardId)).card;
}

/**
 * Why a card lookup failed.
 *
 *   ABSENT:       no row yet, usually because our INSERT has not committed. Defer.
 *   OTHER_ISSUER: the row belongs to another provider. Ignore; deferring would end in a false alert.
 */
type CardLookup =
  | { card: NonNullable<Awaited<ReturnType<typeof selectCardRow>>>; miss: null }
  | { card: null; miss: "ABSENT" | "OTHER_ISSUER" };

async function selectCardRow(providerCardId: string) {
  const [card] = await db
    .select()
    .from(virtualCards)
    .where(eq(virtualCards.cardId, providerCardId));
  return card;
}

async function locateLocalCard(providerCardId: string): Promise<CardLookup> {
  const card = await selectCardRow(providerCardId);
  if (!card) return { card: null, miss: "ABSENT" };

  const issuer = (card as { provider?: string | null }).provider;
  if (issuer && issuer.trim().toLowerCase() !== PROVIDER) {
    console.warn(
      `[Swerv Webhook] card ${providerCardId} is recorded as issued by "${issuer}", ` +
        `not ${PROVIDER} — refusing to act on a Swerv event for another issuer's card`,
    );
    return { card: null, miss: "OTHER_ISSUER" };
  }
  return { card, miss: null };
}

/** The outcome for a failed card lookup: defer if absent, ignore if another issuer's. Shared by all handlers. */
function missOutcome(
  miss: "ABSENT" | "OTHER_ISSUER",
  providerCardId: string,
  eventName: string,
): ProcessOutcome {
  return miss === "ABSENT"
    ? { status: "deferred", note: deferredNote(providerCardId, eventName) }
    : {
        status: "ignored",
        note: `card ${providerCardId} is recorded against another issuer — not Swerv's to act on`,
      };
}

/**
 * Normalise the row count from `db.execute`, which returns `{ rowCount, rows }` or a bare array
 * depending on the driver. A wrong zero would treat every event as a duplicate.
 */
function rowCount(result: unknown): number {
  if (!result) return 0;
  if (Array.isArray(result)) return result.length;
  const obj = result as { rowCount?: number; rows?: unknown[] };
  if (Array.isArray(obj.rows)) return obj.rows.length;
  return typeof obj.rowCount === "number" ? obj.rowCount : 0;
}
