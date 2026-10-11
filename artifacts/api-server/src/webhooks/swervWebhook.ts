/**
 * Swerv webhook handler.
 *
 * ## Order of operations, and why it is this order
 *
 * ```
 *   1. authenticate (shared secret, or HMAC for the confidential event)
 *   2. parse
 *   3. claim  — INSERT the derived event key; a conflict means duplicate, stop
 *   4. process — mutate PulsePay state
 *   5. record  — mark the claimed row processed / failed
 * ```
 *
 * Authentication happens on the raw bytes, before parsing, because for the signed
 * event the signature covers those bytes and verifying after parsing would verify
 * a re-serialisation rather than what arrived.
 *
 * The claim happens **before** processing, not after. The `card_webhook_events
 * .event_key` UNIQUE index is the mutex: two concurrent deliveries of the same
 * event both try to insert, exactly one wins, and the loser stops without
 * processing. Doing this the other way round — process, then record — is a
 * read-then-write race that lets both deliveries through.
 *
 * ## What this handler does NOT do
 *
 * It does not credit or debit a wallet, and it does not compute a fee. Card
 * transactions and provider charges are recorded into `card_transactions` for
 * visibility and reconciliation, and card balances are refreshed from the
 * provider's own reported figure — but no customer wallet is touched anywhere in
 * this file. PulsePay's ledger rules for Swerv cards are not yet defined, and a
 * webhook handler is the worst possible place to invent them: it runs
 * unattended, it retries, and it is driven by an external party.
 *
 * ## State changes reuse the reconciler
 *
 * `card.created`, `card.freezed`, `card.unfreezed` and `card.terminated` all
 * delegate to `cards/lifecycle.reconcileCard`, which reads the card from the
 * issuer and makes local state agree. That is deliberate rather than writing the
 * status directly:
 *
 *   - the webhook says *something changed*, and the provider's own record is a
 *     better source for *what it now is* than the event payload's `"status":
 *     "STATUS"` (which is literally the placeholder in Swerv's documented sample);
 *   - `reconcileCard` already handles unrecognised vocabulary, provider
 *     unreachability, backoff and the `syncStatus` bookkeeping; and
 *   - it must NOT be `lifecycle.transition`, which would send a *new* freeze
 *     instruction to the provider in response to being told the provider already
 *     froze it.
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
 * `deferred` is the outcome added after the USD card lost a race with its own creation.
 *
 * `ignored` means "this event is not ours, or has nothing to do". `deferred` means "this event
 * IS ours and we cannot act on it YET" — the card row does not exist because PulsePay's own
 * INSERT has not committed. Those were the same status, and the difference is a card credit.
 *
 * EVIDENCE, 2026-09-07: `card.transaction` for `card_19LrkAY4mmCYwPAJ6qzz` carrying the $1.00
 * creation funding (`txn_L61D66nXX4mhzTKxGqpo` / `ref_gSw6EwyGpCxcBJY3T1vh`) arrived at
 * 17:19:35.283. `virtual_cards.created_at` for that card is 17:19:35.369 — the webhook won by
 * **86 ms** and was dropped as terminal, so the card's ledger is $1.00 short to this day. The
 * NGN card's identical creation event arrived 214 ms AFTER its row and was recorded normally.
 * Same code, opposite outcome, decided by network timing.
 */
type ProcessStatus = "processed" | "ignored" | "failed" | "deferred";

/**
 * How long to keep retrying a deferred event, and how often.
 *
 * Ten attempts on a 30-second cadence is five minutes. The race being covered is milliseconds
 * wide, so the first retry almost always wins; the long tail exists for the genuinely slow case
 * (issuance that persists its row after a provider round-trip). Past that, an event still
 * naming an unknown card is far more likely to belong to another environment sharing this Swerv
 * business — which is what `ignored` is for.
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
 * Always answers quickly and, once a delivery is authenticated, always answers
 * 2xx — including for a duplicate and for a processing failure. That is
 * deliberate: Swerv retries non-2xx deliveries, and a payload that fails to
 * process will fail identically on every retry, so returning 5xx buys nothing and
 * costs an escalating retry storm. The failure is recorded on the event row and in
 * the logs, where it can be seen and replayed on purpose.
 *
 * An UNauthenticated delivery is the exception and gets a 401, because that is not
 * a processing failure — it is a request that has not earned the right to be
 * processed at all.
 */
export async function handleSwervWebhook(req: Request, res: Response): Promise<void> {
  const rawBody = (req as Request & { rawBody?: Buffer | string }).rawBody;
  const headers = req.headers as unknown as Record<string, unknown>;
  const body = (req.body ?? {}) as SwervWebhookEnvelope;
  const eventName = typeof body.event === "string" ? body.event : undefined;

  // ── 1. Authenticate, on the raw bytes, before trusting anything in the body ─
  const auth = verifySwervWebhook({
    headers,
    rawBody,
    eventName,
    sharedSecret: paymentConfig.swerv.webhookSecret,
    signingKey: paymentConfig.swerv.webhookSigningKey,
  });

  /*
   * ── RECEIPT, BEFORE AUTHENTICATION ──────────────────────────────────────────────────
   *
   * Written here for the same reason `handleInboundWebhook` writes one, and added because this
   * handler did not: a delivery REJECTED at the door left only a `security_events` row, so
   * `webhook_logs` — the table an operator queries, and the one the admin failure diagnostics and
   * the forensic trace read — held nothing at all for it.
   *
   * That is exactly the blindness that made the 9PSB upgrade investigation impossible: "no rows
   * in webhook_logs" was taken as "the provider never called", when it was equally consistent
   * with "the provider called and we refused every attempt". The card issuer had the same gap,
   * and its own `card_webhook_events` table is only written AFTER authentication, so it could not
   * answer the question either.
   *
   * Keyed by digest rather than a timestamp so a retry is recognisably the same delivery — see
   * `unreferencedRef` in PsbInboundWebhook.ts for why a clock reading is the wrong choice.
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
    /* duplicate receipt — this delivery is a retry we already logged */
  }
  const markReceipt = async (status: string) => {
    if (!receiptId) return;
    await db.update(webhookLogs).set({ status }).where(eq(webhookLogs.id, receiptId)).catch(() => {});
  };

  if (!auth.ok) {
    console.warn(`[Swerv Webhook] rejected: ${auth.reason}`);
    await markReceipt(auth.code === "NOT_CONFIGURED" ? "rejected_no_secret" : "rejected_bad_auth");
    /*
     * Recorded as a security event for the same reason the other webhook handlers do it:
     * otherwise somebody probing the card provider's webhook endpoint is invisible to
     * security_events, to the admin failure diagnostics and to the critical-alert path,
     * while the identical probe against 9PSB pages someone.
     *
     * But a MISSING SECRET is not a probe, and filing it as one was a real problem. Swerv
     * retries on its own schedule, so every retry raised a HIGH `webhook_signature_fail`
     * and emailed — enough to exhaust a month's send quota, at which point nothing gets
     * through including the alerts that matter. `webhook_secret_missing` carries a 24-hour
     * coalescing window, so an unset variable says so once a day instead of every few
     * minutes, and the probe alert keeps its short window.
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
     * Authenticated but shapeless. Nothing to dedupe on and nothing to do — but it is now
     * RECORDED and alarmed rather than acked into silence.
     *
     * The `200` stands: Swerv retrying will not add an `event` field, so refusing would trade a
     * silent loss for a retry storm that still loses the event. What was wrong is that an
     * authenticated card notification could be discarded with no durable trace and no alert, so
     * a rename or a shape change on the issuer's side would show up only as card settlements
     * quietly ceasing to arrive.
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

  // ── 2/3. Derive identity and claim it ──────────────────────────────────────
  const identity = deriveSwervEventKey({ envelope: body, headers, rawBody });

  /*
   * A failure to CLAIM is an infrastructure failure, and must answer 5xx.
   *
   * This is the one case where the 200-always policy is wrong. The policy's
   * justification is that a payload which fails to process will fail identically on
   * every retry — true of a bad payload, false of a missing column or an
   * unreachable database. And it is reachable by construction: `runSwervMigrations`
   * adds the audit columns to `card_webhook_events` and is deliberately non-fatal at
   * boot, so if it fails while the table exists, EVERY delivery fails on this
   * insert. Answering 200 there would tell Swerv the event was handled, suppress
   * its retry, and silently kill the whole pipeline while the log filled with
   * handler errors.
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

  // ── 4/5. Process, then record the outcome ──────────────────────────────────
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
       * Release the claim so Swerv's own retry can have another go.
       *
       * Without this, a transient database error inside a handler retired the event
       * permanently: the row stayed, the next delivery was answered "duplicate", and
       * a real card movement was dropped with no operator recourse — because nothing
       * reads `process_status`, and `card_webhook_events` is raw-SQL-only with no
       * replay route. Releasing the claim keeps the idempotency guarantee for events
       * that genuinely completed while making a transient failure recoverable by the
       * mechanism the provider already has.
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

    // Not retryable: the payload itself is the problem and will fail the same way
    // every time. Record it and stop, rather than inviting a retry storm.
    await finishEvent(identity.eventKey, "failed", message).catch(() => {});
    res.status(200).json({ ok: true, event: eventName, result: "failed" });
  }
}

/**
 * Whether a processing failure is worth another delivery.
 *
 * Infrastructure failures are: the same event will succeed once the database or the
 * issuer is reachable again. Data failures are not: a malformed amount will be
 * malformed on every redelivery, and answering 5xx to those buys an escalating
 * retry storm for an event that can never succeed.
 *
 * `PaymentError` already carries this judgement in `retryable`, computed per error
 * class, so provider failures are classified by the adapter layer rather than by
 * string matching here.
 */
function isRetryableProcessingFailure(err: unknown): boolean {
  if (err instanceof PaymentError) return err.retryable;

  /*
   * Postgres conditions worth another delivery.
   *
   *   42703 undefined_column, 42P01 undefined_table — an unfinished migration,
   *         fixed by deploying rather than by discarding the customer's event
   *   57P01/57P03 admin_shutdown / cannot_connect_now, 53300 too_many_connections,
   *         08006/08003 connection failures — transient by definition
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

  /*
   * Walk the cause chain.
   *
   * Drizzle wraps a driver error in its own `Error` and puts the original on
   * `cause`, so the pg error code is NOT on the thrown object — it is one level
   * down. Reading only the top level classified every database fault as
   * non-retryable, which meant a missing table permanently retired real card
   * events instead of asking Swerv to redeliver. A test that drops
   * `card_transactions` is what surfaced this.
   */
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
 * Insert the event key, returning false when it already existed.
 *
 * The UNIQUE constraint on `event_key` does the work. `ON CONFLICT DO NOTHING`
 * plus a `RETURNING` clause distinguishes "inserted" from "already there" in a
 * single statement, so there is no window between checking and writing.
 *
 * The raw payload is stored redacted — the only Swerv card event carrying a secret
 * is `card.contactless.activation`, whose activation code is a bearer credential
 * that Swerv itself keeps out of its webhook logs.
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
 * Delete a claim so the event can be delivered again.
 *
 * Only used for retryable failures. Deleting rather than flagging keeps the
 * duplicate check a single unambiguous question — "has this event been claimed?" —
 * instead of two states the claim query would have to distinguish.
 */
async function releaseClaim(eventKey: string): Promise<void> {
  await db.execute(sql`DELETE FROM card_webhook_events WHERE event_key = ${eventKey}`);
}

/**
 * Mark a claimed event row with its processing outcome.
 *
 * A `deferred` outcome additionally schedules the replay. `processed_at` is deliberately left
 * NULL for a deferral: the event has not been processed, and setting it would make a parked
 * event indistinguishable from a finished one in every report that reads this table.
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
     * ── Issuance failed ──────────────────────────────────────────────────────
     *
     * This event is in Swerv's published list and had no case, so it landed on `default:` and was
     * acknowledged as "no handler". That is not a harmless omission: a card whose creation failed
     * stays in whatever pending state issuance left it in, indefinitely, while the customer waits
     * for something that is never arriving.
     *
     * Reconciled rather than force-written to a failed status, for the same reason the other state
     * events are: Swerv's own record of the card is a better statement of what it now is than a
     * payload whose documented sample carries `"status": "STATUS"`. If the card does not exist at the
     * provider, `reconcileCard` is the code that already knows what to do about that.
     */
    case "card.created.failed":
      return handleCardStateEvent(eventName, envelope);

    /*
     * ── Authorisation ────────────────────────────────────────────────────────
     *
     * Fires when a merchant seeks authorisation, BEFORE `card.transaction` settles. Acknowledged and
     * not acted on, and that is a decision rather than an oversight — which is why it has a case
     * instead of falling through the default.
     *
     * The ledger moves on settlement. Recording a spend at authorisation time would double-count
     * every transaction that then settles, and an authorisation that is reversed or never settles
     * would leave a charge the customer never made. `card.transaction` carries the status ladder
     * (APPROVED / DECLINED / COMPLETED / FAILED / REVERSE) that this integration already follows.
     *
     * It is logged, because "did an authorisation even reach us" is the first question when a
     * customer says a payment was refused and nothing appears anywhere.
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
       * The one-time code a customer needs to add their card to Apple Pay / Google Pay.
       *
       * The channel and retention decisions this used to defer are now made: the code is DELIVERED
       * to the card owner's own registered email and phone (and an in-app nudge that carries no
       * code), and it is NEVER stored, echoed to a client, or logged. It lives only inside the
       * outbound message for the moment it takes to send.
       *
       * The owner is resolved from the issuer's `customer_id`, not from the `email` in the payload —
       * we send to the contact WE hold for that customer, so a malformed or spoofed email field
       * cannot redirect a live code to an attacker.
       */
      const activation = (envelope.data ?? {}) as SwervContactlessActivationEventData;
      const code = typeof activation.activation_code === "string" ? activation.activation_code.trim() : "";
      const customerId = typeof activation.customer_id === "string" ? activation.customer_id.trim() : "";
      if (!code || !customerId) {
        // Acknowledged, not logged with the code. Nothing to deliver.
        console.log("[Swerv Webhook] contactless activation missing code or customer — acknowledged");
        return { status: "ignored", note: "contactless activation missing code or customer" };
      }
      const delivered = await deliverCardActivationCode(customerId, code);
      // No code in the log line — receipt and delivery only.
      console.log(
        `[Swerv Webhook] contactless activation ${delivered ? "delivered to the card owner" : "acknowledged (owner not resolvable)"}`,
      );
      return delivered
        ? { status: "processed", note: "contactless activation code delivered to the card owner" }
        : { status: "ignored", note: "contactless activation for unknown customer" };
    }

    default:
      // Customer/KYC events share one handler: Swerv documents a `customer` webhook
      // family, and any of them can change whether the customer is card-eligible.
      if (eventName.startsWith("customer.")) {
        return handleCustomerEvent(eventName, envelope);
      }
      console.log(`[Swerv Webhook] no handler for ${eventName}`);
      return { status: "ignored", note: `unhandled event ${eventName}` };
  }
}

/**
 * `card.created` / `card.freezed` / `card.unfreezed` / `card.terminated`.
 *
 * Delegates to the reconciler rather than trusting the payload's status — Swerv's
 * documented sample for these events literally carries `"status": "STATUS"`, so
 * the payload is a notification that something changed, not a reliable statement
 * of what it changed to.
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
     * DEFERRED when ABSENT — see the `ProcessStatus` note.
     *
     * "A card we have never seen" was the old reading, and for a `card.created` arriving
     * milliseconds before our own INSERT commits it is simply wrong: it is our card, and the
     * only thing missing is time. Dropping it here also skipped `backfillCardDetails`, which is
     * the one moment a card's mask, expiry and PAN are readable.
     */
    if (found.miss === "ABSENT") {
      console.warn(`[Swerv Webhook] ${eventName} for card ${providerCardId} not yet persisted — deferring`);
    }
    return missOutcome(found.miss, providerCardId, eventName);
  }
  const card = found.card;

  // `card.created` is the only point at which a card's details become readable.
  // Backfill them BEFORE reconciling, so a card that was persisted as a pending
  // placeholder ends up with a real mask, expiry and stored PAN.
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
 * `customer.*` — the issuer changed its mind about a customer.
 *
 * These events are what make proactive KYC synchronisation complete: PulsePay pushes
 * verified KYC up at each tier approval, and Swerv pushes its verdict back here. Until
 * that verdict arrives a customer is `ISSUER_KYC_PENDING` and cannot create a card, so
 * handling these is what actually opens the gate.
 *
 * The customer is re-read from the provider rather than trusted from the payload, for
 * the same reason the card state events reconcile: the event says something changed,
 * and the provider's own record is the authority on what it changed to. That also means
 * a forged or replayed event cannot mark somebody card-eligible — the answer comes from
 * an authenticated API call, not from the request body.
 */
/**
 * Deliver a card wallet-activation code to its owner — and to nowhere else.
 *
 * ## The one rule this function exists to honour
 *
 * The activation code is a bearer credential: whoever has it can add the card to a phone wallet. So
 * it is delivered ONLY to the contact details PulsePay holds for the card's owner — their registered
 * email and phone — and it is NEVER persisted, echoed to a client, or written to a log. It lives
 * inside the outbound message for the moment it takes to send and nowhere else. The in-app nudge
 * deliberately carries NO code, because the in-app row is durable storage.
 *
 * ## White-label
 *
 * The copy names Apple Pay / Google Pay (the customer's destination wallet) and never the issuer or
 * the SMS courier — a customer of a white-label product never meets the names of the vendors behind
 * it.
 *
 * ## Best-effort, and it must never throw
 *
 * The webhook has already authenticated the event; a failure to reach one channel must not fail the
 * delivery of the others, nor turn the webhook into a 5xx the provider will retry. Each channel is
 * guarded, and the issuer emails the customer directly as its own fallback if none of ours land.
 */
async function deliverCardActivationCode(customerId: string, code: string): Promise<boolean> {
  try {
    const userId = await findUserByProviderCustomerId(PROVIDER, customerId);
    if (!userId) return false;

    const [u] = await db
      .select({ email: users.email, phone: users.phone, firstName: users.firstName })
      .from(users)
      .where(eq(users.id, userId));

    // The in-app nudge — no code in it, because this row is stored. It just points the customer at
    // the message that does carry the code.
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
    // Swallowed on purpose: the issuer emails the customer directly as a fallback, and this must
    // never fail the webhook. Not logged with the code.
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
    // May belong to another environment sharing the Swerv business, or to a customer
    // created outside PulsePay. Worth recording, not worth failing.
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
 * Fill in the card details that did not exist when the card was first persisted.
 *
 * ## Why this is necessary
 *
 * Swerv's `POST /cards` returns only `{ card_id, message }`. When the follow-up
 * read is not ready in time, `SwervAdapter.createVirtualCard` returns a `pending`
 * DTO with a placeholder mask, empty expiry and no PAN — deliberately, because
 * fabricating those would be worse and throwing would orphan a real card. The
 * create route persists exactly that.
 *
 * Nothing else ever replaced those values. `reconcileCard` writes only the status
 * and sync columns, and `POST /api/cards/:id/reveal` reads the PAN from
 * `full_card_number_encrypted` — so without this function a Swerv card issued
 * asynchronously would show `•••• •••• •••• ••••` with a blank expiry for its
 * whole life, and reveal would return `CARD_DETAILS_UNAVAILABLE` forever on a card
 * that is real and spendable.
 *
 * ## Only ever fills gaps
 *
 * Every field is written only when the local value is missing. A card whose
 * details were captured at issuance is left alone, and a later `card.created`
 * redelivery cannot overwrite good data with worse.
 *
 * The PAN is encrypted with the same `encryptPii` used by the create route, and
 * the CVV is deliberately not persisted — PCI DSS, and `migrate_card_pci.ts`
 * exists to destroy CVVs that earlier code stored.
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
  // `getCard` swallows errors and returns null. A null here means the issuer had
  // nothing to say, which is a reason to try again later — never a reason to write
  // placeholder values over the ones we have.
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

  // Field NAMES only — never a PAN, never a CVV, never the mask's digits.
  return ` (backfilled: ${Object.keys(patch).filter((k) => k !== "updatedAt").join(", ")})`;
}

/**
 * The moment a provider event describes, for ordering two deliveries against each other.
 *
 * Falls back to `now` when the payload carries no usable timestamp — which makes an undated
 * event the NEWEST rather than the oldest. That direction is deliberate: an undated event
 * cannot be shown to be stale, and treating it as ancient would silently discard a real
 * balance. The opposite risk, adopting a figure that is already current, costs nothing.
 */
function providerEventTime(raw: string | null | undefined): Date {
  if (!raw) return new Date();
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/**
 * `card.updated` — fired when a card is funded, despite the name.
 *
 * It also fires on freeze and unfreeze — OBSERVED 2026-09-09, events 52 and 55 in the durable
 * inbox, carrying `status: "FREEZE"` and `status: "ACTIVE"`. The note below used to say
 * "funding only", and that misreading is part of why a balance overwrite during a freeze was
 * unexpected.
 *
 * Records the provider's reported balance onto the local card. This is a
 * read-through of the issuer's own figure, not a ledger movement: no wallet is
 * touched, and no `card_transactions` row is written here (the corresponding
 * `card.transaction` event with `category: FUNDING` is what records the movement).
 */
async function handleCardUpdated(envelope: SwervWebhookEnvelope): Promise<ProcessOutcome> {
  const data = (envelope.data ?? {}) as SwervCardUpdatedEventData;
  const providerCardId = data.id;
  if (!providerCardId) return { status: "ignored", note: "event carried no card id" };

  const found = await locateLocalCard(providerCardId);
  /*
   * DEFERRED when ABSENT: `card.updated` carries the issuer's AUTHORITATIVE balance, which is
   * the figure this integration treats as the source of truth. Dropping one leaves the stored
   * balance describing an older moment with nothing scheduled to correct it.
   */
  if (found.miss) return missOutcome(found.miss, providerCardId, "card.updated");
  const card = found.card;

  if (typeof data.balance !== "number") {
    return { status: "ignored", note: "card.updated carried no numeric balance" };
  }

  const currency = (card.currency ?? "USD").toUpperCase();
  const balance = fromWireAmount(data.balance, currency);

  /*
   * Guarded on the EVENT's own time, so a late delivery cannot roll the balance backwards.
   *
   * Swerv fire `card.updated` and `card.transaction` for one movement within milliseconds and
   * guarantee nothing about their order or their delivery order after a retry. Both carry an
   * authoritative balance, so whichever lands last wins — and if the loser is the NEWER event,
   * an absolute write would replace a current figure with a stale one and hold it until the next
   * movement.
   *
   * `balance_synced_at` records what moment the stored balance describes; this write happens only
   * if the incoming event describes that moment or later. `>=` rather than `>` because two events
   * for the same movement legitimately share a timestamp and agree on the value.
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
    /*
     * Recorded, not silently dropped. A stale delivery is normal; a PERSISTENT stream of them
     * means the provider is replaying or our clock handling is wrong, and that is only visible
     * if each one leaves a trace.
     */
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
 * `card.transaction` — a card movement (spend, funding, withdrawal, reversal).
 *
 * Written to `card_transactions`, which is the card's own ledger and is distinct
 * from the customer wallet. Nothing here credits or debits a wallet.
 *
 * `providerRef` carries Swerv's reference so a row can be matched back to the
 * provider during reconciliation, and `status` is normalised through the mapper so
 * `REVERSE` (Swerv's spelling) is recorded as `REVERSED` rather than silently
 * failing an equality check against `"REVERSED"`.
 */
async function handleCardTransaction(envelope: SwervWebhookEnvelope): Promise<ProcessOutcome> {
  const data = (envelope.data ?? {}) as SwervCardTransactionEventData;
  const providerCardId = data.card_id ?? data.id;
  if (!providerCardId) return { status: "ignored", note: "event carried no card id" };

  const found = await locateLocalCard(providerCardId);
  /*
   * DEFERRED when the row is merely ABSENT. This is the site that lost the $1.00.
   *
   * `card.transaction` is the event that WRITES THE LEDGER. Returning `ignored` here threw away
   * a completed provider money movement permanently, with no retry and nothing reading
   * `process_status` to notice. The card row arrived 86 ms later and the credit was never
   * recorded. Parking it costs one row and a 30-second wait.
   *
   * A card belonging to ANOTHER issuer is still ignored — see `missOutcome`.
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

  /*
   * `transaction_id` is the transaction's unique identifier; `reference` is retained
   * alongside it for reconciliation. Both confirmed by Swerv on 2026-08-31 — before that
   * the sample payload's duplicated `id`/`card_id` made it look as though the transaction
   * had no identifier of its own, and `reference` was used as the key.
   */
  const providerTxnId = data.transaction_id || data.reference || data.id || null;
  const providerRef = data.reference || data.transaction_id || data.id || null;

  /*
   * Is this Swerv settling one of OUR pending withdrawals?
   *
   * If so this event is not a new ledger fact to append — it is the missing half of a
   * withdrawal PulsePay already authorised, and the withdrawal module owns the whole
   * response to it: it credits the customer's naira wallet, settles the PENDING
   * `card_transactions` row it created, and links the two.
   *
   * Handled before the insert and before the balance adjustment below, because both of
   * those would otherwise double-count: the withdrawal already wrote its own card-ledger
   * row and already debited `virtual_cards.balance` when it took the hold.
   */
  if (isSwervWithdrawalCategory(data.category)) {
    const settled = await settlePendingWithdrawal({
      providerCardId,
      amount,
      status,
      rawType: data.type,
      /*
       * `data.transaction_id` ONLY — deliberately not the `providerTxnId` computed above.
       *
       * That variable falls back to `reference` and then `id` because it is the *dedupe* key,
       * where any stable value will do. This is a *correlation* key, where the wrong value is
       * far worse than none: Swerv named `transaction_id` as the field that matches the
       * withdraw response's `transaction.id`, and said nothing of the sort about the others.
       *
       * Matching on a fallback would risk confirming a withdrawal against an unrelated
       * transaction that happened to share an identifier — the precise error that made
       * `card.charges` promotion unsafe. Absent means absent: null here falls back to the
       * card-and-amount match, which is honest about knowing less.
       */
      providerTransactionId: data.transaction_id ?? null,
      providerRef,
      reason:
        (data as { reason?: string; description?: string }).reason ??
        (data as { description?: string }).description ??
        data.status,
    });
    if (settled) return settled;
    // No pending withdrawal matched. Fall through and record it as an ordinary card
    // movement — it is a withdrawal somebody made outside PulsePay's flow, or one already
    // resolved, and either way the card ledger should still show it.
  }

  /*
   * ── A provider funding observation ─────────────────────────────────────────
   *
   * Only transaction_id is issuer-confirmed correlation identity. reference remains evidence for
   * reconciliation and is never queried or constrained. Without transaction_id the observation is
   * preserved as its own row; no amount/time/reference guess is used to suppress another event.
   */
  const fundingIdentity = fundingEvent
    ? fundingProviderIdentity({
        providerName: PROVIDER,
        providerTransactionId: data.transaction_id ?? null,
        providerReference: data.reference ?? null,
      })
    : null;

  /*
   * ── THE MERCHANT ────────────────────────────────────────────────────────────
   *
   * Swerv sends seven structured merchant fields (see `SwervCardTransactionEventData`).
   * This site used to read exactly one of them and flatten it into free text:
   *
   *     description: "NETFLIX.COM (subscription)"
   *
   * So the only merchant information that survived was a packed acquirer string
   * with our own category note glued on, and the apps had nothing better to show
   * than `POS-NETFLIX-US`. The MCC, the acquirer's merchant id, the city and the
   * country were all discarded on arrival and were unrecoverable afterwards.
   *
   * They are now stored. `merchantName` keeps the provider's value VERBATIM — it is
   * the evidentiary record a disputed charge turns on, so it is never cleaned in
   * place. The cleaned, displayable name lives on `card_merchants` keyed by
   * `merchantKey`, which means correcting one label fixes every past transaction at
   * that merchant instead of requiring a backfill.
   */
  const rawMerchant = data.merchant_name?.trim() || null;
  const parsedMerchant = parseMerchantDescriptor(rawMerchant);

  /*
   * `description` is still written, unchanged in format.
   *
   * It is not redundant and it is not legacy: `pulsepay-web`'s ledger renders
   * `tx.description` today, and rows for fundings, fees and withdrawals have a
   * human sentence there and no merchant at all. Dropping it to avoid duplication
   * would blank the web ledger for every non-merchant row.
   */
  const descriptionParts = [rawMerchant, data.category ? `(${data.category})` : undefined].filter(
    Boolean,
  );

  /*
   * Is this a subscription?
   *
   * `data.category` is the provider's own signal and it was ONLY ever written into
   * `description` above — glued to the merchant name as "(subscription)". That made the one
   * piece of recurrence information we receive unqueryable, so "what am I paying monthly?"
   * would have meant a LIKE over free text. It is now stored verbatim alongside a derived
   * verdict and the reason for it. See cards/recurringCharge.ts.
   *
   * `classifyRecurring` cannot throw — every input is optional — because a classification
   * that fails must never stop a record of the customer's money moving from being written.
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
   * Register the merchant so its logo can be resolved later.
   *
   * AFTER the insert and deliberately not awaited for its result: this is a local
   * upsert that bumps a counter, it makes no external call, and it must not be
   * able to affect whether the transaction above was recorded. `recordMerchantSighting`
   * swallows its own errors for the same reason — a missing logo is not a reason to
   * lose a record of a customer's money moving.
   *
   * Gated on the parser having produced BOTH a key and a label. A descriptor like
   * "POS 1234567 LAGOS" yields neither, and creating a row called "Pos" or
   * "1234567" would put a garbage entry in the brand catalogue and then try to find
   * a logo for it.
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
   * Keep the card's own balance in step with the issuer.
   *
   * Swerv fires `card.updated` on FUNDING only, so without this a card's stored
   * balance would be stale-high from its first spend until the next top-up. That
   * matters beyond display: `cards/withdrawal.ts` uses `virtual_cards.balance` as
   * the atomic authority for how much may be withdrawn, so a stale balance becomes
   * the number a withdrawal is validated against the moment money movement is
   * enabled.
   *
   * ── WHY THIS TAKES THE ISSUER'S FIGURE INSTEAD OF ADDING THE AMOUNT ──────────
   *
   * This was `balance = GREATEST(0, balance + delta)`, and the reasoning for the
   * relative form was that two concurrent events then cannot lose one another's
   * effect. That is true of two increments, and it is the wrong shape here, because
   * the OTHER writer is not an increment: `card.updated` sets the balance absolutely
   * from the issuer's figure, and Swerv deliver both events for the same movement
   * within milliseconds of each other.
   *
   * So one funding was counted twice. PRODUCTION VERIFIED from the durable webhook
   * inbox, card_19LrkAY4mmCYwPAJ6qzz on 2026-09-09:
   *
   *   18:00:04.535  card.updated      balance := 3.93          ← issuer's figure
   *   18:00:04.538  card.transaction  CREDIT 1.41  → 3.93 + 1.41 = 5.34   ← ours
   *   18:02:39.716  card.updated      balance := 5.34          ← issuer's figure
   *   18:02:39.721  card.transaction  CREDIT 1.41  → 5.34 + 1.41 = 6.75   ← ours
   *   18:03:54.997  card.updated      balance := 4.34  (after a $1 withdrawal)
   *
   * The customer read $6.75, withdrew $1.00, and watched the balance fall to $4.34 —
   * a visible $2.41 for a $1 withdrawal, reported as "$2 taken for a $1 withdrawal".
   * There was no double debit: the issuer's own sequence was 2.52 → 3.93 → 5.34 →
   * 4.34 throughout, and $5.34 − $1.00 = $4.34 exactly. The only wrong number was
   * ours, and it was wrong by one funding every time a card was funded.
   *
   * Note which ordering produces it. `+delta` after the absolute set double-counts;
   * `+delta` before it is silently discarded. Both orderings are wrong, and the
   * relative form cannot be correct in either, because the amount it adds is already
   * inside the figure the other writer just stored.
   *
   * `card_balance` — the issuer's balance AFTER this transaction, carried in this
   * very payload — makes both writers absolute reads of the same authority. That is
   * what makes delivery order stop mattering: the two events for one movement now
   * agree on the value, so whichever lands last writes the same number. It is also
   * idempotent, where an increment never can be.
   *
   * The relative form is kept only for a delivery with no `card_balance` (it is
   * absent from Swerv's published sample), and only for settled movements — a
   * DECLINED or FAILED transaction moved no money. It stays floored so a balance can
   * never go negative.
   */
  /*
   * A failed or declined authorisation is a failure event, not just a ledger row.
   *
   * `cards/failures.ts` classifies the provider's reason, decides whether Swerv has
   * confirmed the failure is billable, charges the customer fee only if so, and counts it
   * towards the protective freeze only if the category is eligible AND it is billable.
   * All of that is idempotent on Swerv's own transaction reference, so a redelivery
   * cannot charge twice or freeze twice.
   *
   * Deliberately NOT inferred from the status alone: Swerv publishes a fee for failed
   * transactions, but that is not the same as Swerv having charged for THIS one.
   */
  if (status === "DECLINED" || status === "FAILED") {
    const failure = await recordCardFailure({
      cardId: providerCardId,
      provider: PROVIDER,
      // Swerv's transaction id is the idempotency key. Falling back to the reference and
      // then the payload id keeps an id-less event de-duplicated rather than reprocessed.
      providerEventKey:
        providerTxnId || `${providerCardId}:${data.updated_at ?? ""}`,
      // Kept alongside the key so a card.charges event naming the reference rather than
      // the transaction id can still promote this failure to billable.
      providerReference: data.reference ?? null,
      providerReason:
        (data as { reason?: string; description?: string; report_message?: string }).reason ??
        (data as { description?: string }).description ??
        (data as { report_message?: string }).report_message ??
        data.status,
      amount,
      currency,
      merchantName: data.merchant_name,
      // The evidence billability is decided from. `charges` is what Swerv reported it
      // took on this transaction; absent or zero means no confirmation, which means no
      // customer fee.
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
  /*
   * `fromWireAmount`, the same conversion `card.updated` applies to `data.balance`.
   * Using the same function for both is the point: these are two reports of one
   * quantity, and a unit rule that is ever wrong must be wrong for both of them
   * together, or the drift this fixes comes straight back.
   */
  const issuerBalance =
    typeof data.card_balance === "number" && Number.isFinite(data.card_balance)
      ? fromWireAmount(data.card_balance, currency)
      : null;

  const applyCardBalance = async (dtx: any): Promise<boolean> => {
    if (issuerBalance !== null) {
      /*
       * Same ordering guard as `card.updated` — see the note there. This is the other half of the
       * pair Swerv send for one movement, so it is the other half that has to refuse a stale write.
       */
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
        /* The reversal claim and this inverse/snapshot commit or roll back together. */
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
         * Identified terminal failures may still synchronize an issuer snapshot. REVERSED is
         * excluded: it may change balance only after claiming reversal of a prior application.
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
   * Tell the customer about a settled merchant charge.
   *
   * This is the notice that catches fraud. A virtual card is not in anyone's pocket and its
   * activity is not visible anywhere the customer passes by, so a charge they did not make is
   * something they can only learn about from us — and `cardSpendEmailHtml` has sat imported
   * and never invoked since it was written.
   *
   * Narrow on purpose. `status === "SUCCESS"` and `type === "DEBIT"` only: a DECLINED
   * transaction has its own notice with its own fee, a REVERSED one is money coming back, a
   * CREDIT is a funding announced by the funding path, and both the withdrawal and the
   * synchronous-funding branches have already returned before this line. So what remains is
   * exactly "a merchant successfully charged this card".
   *
   * Queued and not awaited-for-correctness: a webhook handler that fails because a mail host
   * was slow gets the event redelivered, and re-running a money-moving handler to retry an
   * email is a bad trade.
   */
  if (status === "SUCCESS" && type === "DEBIT" && amount > 0) {
    // The cleaned label when a rule justified one, and the raw acquirer string otherwise —
    // which is what `ParsedDescriptor.label`'s null case documents as the correct fallback.
    // "POS-NETFLIX-US" is unlovely but it is something the customer can recognise; an
    // empty merchant on a charge alert is not.
    const merchant = parsedMerchant.label ?? rawMerchant;
    /*
     * One key for both channels, derived from the provider's own transaction id — which is
     * also what `card_webhook_events` dedupes redeliveries on. A redelivered charge must not
     * announce itself twice: two alerts for one purchase reads as being charged twice, which
     * is exactly the alarm this is supposed to raise honestly.
     */
    const eventKey = providerTxnId || `${providerCardId}:${data.updated_at ?? ""}`;

    void emailCardSpend({
      userId: card.userId,
      cardId: providerCardId,
      /*
       * The currency Swerv reported, not an assumed dollar.
       *
       * This passed `amountUsd: amount` and the template printed `$`. `currency` here is the
       * event's own field — the same one the log line below prints — so a naira card charge
       * announced itself to the customer in dollars while the server log beside it said NGN.
       */
      amount,
      currency,
      merchant,
      reference: providerRef ?? providerTxnId ?? "—",
      providerEventKey: eventKey,
    });

    /*
     * ── And a push, which this path did not have ──────────────────────────────
     *
     * A card-spend push existed, but only in the previous issuer's webhook handler — an
     * issuer that never delivered a single card event. So in practice a customer whose card
     * was charged got an email and nothing on their phone, and the gap was invisible because
     * the code for it was sitting in a handler nobody could trigger. Deleting that handler
     * with its issuer on 2026-09-07 is what surfaced it.
     *
     * Email is not a substitute here. This is the fraud alert: the whole reason it exists is
     * that a virtual card is not in anybody's pocket and its use is not visible anywhere the
     * customer passes by. Minutes matter, and a push is the only channel that reaches them in
     * minutes.
     *
     * `void`, after the balance write, outside any transaction: the push queue must never be
     * able to fail a settled debit or cause Swerv to redeliver a money event.
     */
    void notifyUser({
      userId: card.userId,
      title: "Card payment",
      body:
        // The event's currency. This is the fraud alert; a naira charge shown as dollars is
        // a figure the customer cannot match against anything and may dismiss as not theirs.
        `${formatMoney(amount, currency)} was charged at ${merchant || "an online merchant"}. ` +
        /*
         * "Not you? Freeze the card now." became a statement.
         *
         * A rhetorical question is the wrong register for the most serious notification this
         * app sends, and "freeze the card now" is an instruction shouted without saying what
         * it achieves. The replacement is a conditional the customer can act on, and it still
         * leads with the action because minutes matter on a card they cannot see.
         */
        `If you did not authorise this payment, freeze your card immediately.`,
      type: "warning",
      category: "MONEY",
      iconType: "card",
      // Max importance. A charge the customer may not have made is not a "general" notice.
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
 * Resolve a pending PulsePay withdrawal from Swerv's settling event.
 *
 * Returns an outcome when this event belonged to a withdrawal PulsePay had authorised, and
 * `null` when it did not — in which case the caller records it as an ordinary card
 * movement.
 *
 * ## Why the customer's wallet is credited here and not at authorisation
 *
 * `POST /cards/{id}/withdraw` answers `{ message }`. That cannot tell us the funds moved,
 * so `cards/withdrawal.ts` holds the card balance and waits. This event is the
 * confirmation it was waiting for, and it is the first moment at which crediting the
 * customer is a statement of fact rather than a hope.
 *
 * ## A failed withdrawal is not a decline the customer pays for
 *
 * Deliberately does NOT go through `recordCardFailure`. That path exists for declined
 * *spend* — a merchant authorisation Swerv may have charged us for. A withdrawal PulsePay
 * initiated and Swerv refused is our instruction failing, and billing the customer $1.00
 * for it would be charging them for our own request.
 */
async function settlePendingWithdrawal(args: {
  providerCardId: string;
  amount: number;
  status: string;
  /** Swerv's raw `type`. The authoritative confirmation requires DEBIT specifically. */
  rawType?: string | null;
  /**
   * Swerv's `transaction_id` — the id of the underlying card transaction.
   *
   * Swerv confirmed (2026-08-31) that for a WITHDRAW settlement this matches the
   * `transaction.id` returned by the withdraw call, which PulsePay stores on the withdrawal
   * at authorisation. It is therefore the exact correlation key, and passing it here is what
   * turns the match from an inference into a lookup.
   */
  providerTransactionId: string | null;
  providerRef: string | null;
  reason?: string | null;
}): Promise<ProcessOutcome | null> {
  const { providerCardId, amount, status, providerRef } = args;

  /*
   * A reversal is matched on the reference, not on a pending row: by definition the
   * withdrawal it reverses was already CONFIRMED, so there is nothing pending to find.
   */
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
      /*
       * More came back than went out. Recorded as processed rather than retried — a
       * redelivery would reach the same conclusion — but the withdrawal is deliberately
       * left pending so the sweeper escalates it and a human looks at it.
       */
      return {
        status: "processed",
        note: `WITHDRAW settlement amount ${amount} exceeds the pending withdrawal — left for review`,
      };
    }
    if (match.reason === "PROVIDER_TRANSACTION_MISMATCH") {
      /*
       * The card has a pending withdrawal authorised under a DIFFERENT issuer transaction.
       *
       * Processed, not retried: a redelivery reaches the same conclusion, and the mismatch is
       * a fact about the two records rather than a transient problem. The withdrawal stays
       * pending so the sweeper escalates it, because whichever of the two is wrong, a human
       * has to decide — silently confirming would pay this withdrawal's quote out against
       * another transaction's settlement.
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
     * Swerv named the authoritative confirmation exactly (2026-08-31):
     * `category: WITHDRAW`, `status: COMPLETED`, `type: DEBIT`. Category is checked by the
     * caller and COMPLETED maps to SUCCESS, so this is the third leg.
     *
     * Checked against the RAW type rather than the mapped one, because
     * `mapSwervTransactionType` returns DEBIT for anything in the WITHDRAW category — so
     * asserting the mapped value would be asserting nothing. A WITHDRAW that reports
     * CREDIT is not the event Swerv described, and paying a customer out on it would be
     * paying out on something we do not understand.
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
      // What Swerv actually returned to the business balance, which is net of its own
      // withdrawal fee. Recorded for reconciliation; it does not change the payout.
      providerSettledAmount: amount,
    });
    if (!result.ok) {
      /*
       * Retryable on purpose. The withdrawal is still PENDING because the credit
       * transaction rolled back, so asking Swerv to redeliver is the cheapest correct
       * recovery — and `finishEvent`/`releaseClaim` upstream turn a thrown retryable
       * outcome into exactly that.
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

  /*
   * PENDING or UNKNOWN. Leave the withdrawal exactly as it is.
   *
   * Swerv reporting a transaction as still pending is not news, and treating an
   * unrecognised status as either outcome would be inventing a settlement decision from a
   * value we do not understand.
   */
  console.log(
    `[Swerv Webhook] withdrawal ${pending.id} on ${providerCardId} still ${status} — no change`,
  );
  return { status: "processed", note: `withdrawal ${pending.id} still ${status}` };
}

/**
 * `card.charges` — a provider fee that Swerv took from the business wallet because
 * it could not be taken from the card.
 *
 * Recorded as a `FEE` row against the card so it is visible and reconcilable.
 * Deliberately NOT passed on to the customer: whether a Swerv decline fee or
 * cross-border fee is absorbed by PulsePay or recharged to the cardholder is a
 * pricing decision, and pricing is explicitly out of scope for this integration.
 */
async function handleCardCharge(envelope: SwervWebhookEnvelope): Promise<ProcessOutcome> {
  const data = (envelope.data ?? {}) as SwervCardChargeEventData;

  /*
   * ── THE CARD IS NESTED, AND THIS EVENT WAS BEING DROPPED ─────────────────
   *
   * This read `data.card_id ?? data.id`. Swerv's real `card.charges` payload has no top-level
   * `card_id`, and its `data.id` is the FEE transaction's id (`txn_…`) — so on every live delivery
   * this resolved a transaction id, looked for a card by it, found none, and returned
   * `{ status: "ignored", note: "card txn_… is not in virtual_cards" }`.
   *
   * Every decline fee and cross-border fee Swerv charged us went unrecorded, behind a log line that
   * reads like a legitimate skip. The tests did not catch it because every fixture supplied a
   * top-level `card_id` — they asserted our assumption about the payload rather than the payload.
   *
   * `data.card.id` first, then the flat form for any charge payload that does carry one. `data.id` is
   * deliberately NOT a fallback any more: it is a fee transaction id, and using it as a card id is
   * either a miss or, if it ever collided with a real provider card id, a fee booked against the
   * wrong customer's card.
   */
  const providerCardId = chargeCardId(data);
  if (!providerCardId) {
    /*
     * Louder than an ignore. A charge we cannot attribute is a cost we are paying and not recording,
     * and the shape of this payload is the thing that just went wrong once.
     */
    console.error(
      `[Swerv Webhook] card.charges carried no card id — keys present: ${Object.keys(data).join(", ")}`,
    );
    return { status: "ignored", note: "event carried no card id" };
  }

  const found = await locateLocalCard(providerCardId);
  /*
   * DEFERRED when ABSENT: a charge is money leaving the card, so losing one understates what
   * the customer was billed. Same race as `card.transaction`.
   */
  if (found.miss) return missOutcome(found.miss, providerCardId, "card.charges");
  const card = found.card;

  /*
   * The charge payload carries no `currency` of its own in Swerv's sample, so the card's is the
   * answer — a fee on a USD card is charged in USD.
   */
  const currency = (data.currency ?? card.currency ?? "USD").toUpperCase();

  /*
   * `readSwervAmount`, not `fromWireAmount`.
   *
   * Swerv's sample carries `"amount": 0.3`, and a minor-unit amount cannot be fractional — the minor
   * unit is by definition indivisible. Passing that through the confirmed ÷100 rule recorded a
   * thirty-cent fee as $0.003. See amounts.ts: a fractional value is proof of major units, and an
   * integer keeps the confirmed interpretation because nothing in the payload settles it.
   */
  /*
   * Swerv's docs state this event "is not emitted when the fee is successfully taken directly from
   * the card" — so its arrival means the fee landed on PulsePay's business wallet. A payload saying
   * otherwise contradicts the documented contract, which is worth noticing rather than assuming.
   */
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
    /*
     * The RAW wire amount is kept in the description.
     *
     * If Swerv ever states that this field is minor units after all, these rows can be recomputed —
     * because the number they actually sent was never discarded. Keeping only a converted value is
     * what makes a unit error permanent.
     */
    description: `Provider charge: ${data.charge_type ?? "unspecified"}` +
      (data.funding_source ? ` (from ${data.funding_source})` : "") +
      (read.raw !== null ? ` [wire ${read.raw} read as ${read.unit}]` : ""),
    providerRef: data.reference || data.id || null,
  });

  /*
   * A decline fee CAN confirm that an earlier failure was billable — but only if the payload
   * says which failure, and today it does not.
   *
   * Swerv confirmed on 2026-08-31 that `card.charges` contains **no** identifier for the
   * transaction that caused the charge. `card.transaction.transaction_id` identifies a card
   * transaction; this event's `reference` and `id` identify the separate fee transaction
   * debited from PulsePay's own business wallet. On card id, merchant details and timestamps
   * their position is explicit: they "should not be treated as a definitive causal match".
   *
   * They have said they intend to expose an originating transaction id. When it arrives this
   * branch starts working with no further change.
   */
  if ((data.charge_type ?? "").trim().toUpperCase() === "CARD_DECLINE_FEE") {
    /*
     * ── Only an explicitly-named source transaction may promote a failure ─────
     *
     * This previously read `data.transaction_id || data.reference || data.id` and matched it
     * against the identifiers recorded on a failure. Given the above, that was wrong in the
     * dangerous direction: either it never matched — making it decoration — or it
     * coincidentally matched an unrelated failure and charged a customer PulsePay's
     * failed-transaction fee for a decline that was not theirs.
     *
     * There is no acceptable version of guessing here, because the consequence is money
     * leaving one identified person's wallet. So promotion requires a field whose NAME
     * asserts the link, rather than a reinterpretation of a field that means something else.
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
       * Logged as a known, measurable gap rather than passed over in silence.
       *
       * The fee is real and PulsePay has paid it; what is missing is which decline it belongs
       * to. Recording that makes the volume of unattributable fees visible in
       * reconciliation — which is both how the absorbed cost gets sized and how we notice the
       * day Swerv starts sending a source id.
       *
       * The repeated-failure freeze does NOT wait for this to be resolved. It counts
       * `UNKNOWN` declines directly — see `countsTowardsProtection` in declineReasons.ts.
       * Only the customer-facing FEE is withheld, because only the fee is money.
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
 * Look up a card by the issuer's card id, confirming it is actually a Swerv card.
 *
 * The issuer check is the point. Matching on `card_id` alone would let a
 * Swerv-authenticated delivery rewrite the balance and provider status of — or
 * trigger a provider read against — a row from another issuer that happened to share
 * an id. A collision is improbable given how issuers mint ids, but this is the
 * same class of cross-provider confusion `provider_customers` exists to prevent,
 * and the `provider` column makes the guard free.
 *
 * A null `provider` is accepted, because rows predating that column cannot be
 * attributed and refusing them would strand legitimate events.
 */
async function findLocalCard(providerCardId: string) {
  return (await locateLocalCard(providerCardId)).card;
}

/**
 * Why a card lookup failed — because the two reasons deserve opposite treatment.
 *
 * `findLocalCard` returned `null` for both "no such row" and "that row belongs to another
 * issuer", and every caller treated the pair identically. That was harmless while both answers
 * led to `ignored`. It stopped being harmless the moment "no such row" started DEFERRING:
 *
 *   · ABSENT — the row is not there. Usually PulsePay's own INSERT has not committed yet
 *     (measured: a provider event beating it by 86 ms), so waiting is exactly right.
 *   · OTHER_ISSUER — the row is there and `provider` names somebody else. Waiting cannot help,
 *     because nothing about this card will ever change to make a Swerv event apply to it.
 *     Deferring it would retry ten times and then raise a HIGH-severity "unrecorded provider
 *     movement" alert about a card that is not Swerv's — which is how a genuine alert gets
 *     trained into noise.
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

/**
 * The outcome for a lookup that found nothing: park it, or drop it.
 *
 * One place, so the four handlers cannot drift apart on the distinction — which is precisely
 * what happened to the funding paths for the two currencies.
 */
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
 * Normalise the row count from `db.execute`.
 *
 * The driver returns `{ rowCount, rows }` in some configurations and a bare array
 * in others; handling both keeps the claim check correct regardless of the pool
 * the caller wired up. Getting this wrong in the pessimistic direction would treat
 * every event as a duplicate and process nothing.
 */
function rowCount(result: unknown): number {
  if (!result) return 0;
  if (Array.isArray(result)) return result.length;
  const obj = result as { rowCount?: number; rows?: unknown[] };
  if (Array.isArray(obj.rows)) return obj.rows.length;
  return typeof obj.rowCount === "number" ? obj.rowCount : 0;
}
