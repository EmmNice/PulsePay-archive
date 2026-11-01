/**
 * The inbound-webhook money pipeline shared by every provider. Provider-specific parsing lives
 * in the InboundWebhookProvider implementations; the money-safety steps live here once:
 * receipt log, authenticate (fails closed), idempotency via UNIQUE(provider, event_ref), fast
 * ack (9PSB retries on slow acks), server-to-server re-confirm, exact amount in integer kobo,
 * and a single credit under the wallet row lock with the KYC cap enforced.
 *
 * A wallet is credited only after confirm() returns confirmed=true, using the provider-stated
 * amount. If confirm() throws, nothing is credited and the event is marked failed. Credits are
 * keyed on the provider's stable reference so retries and the redirect callback cannot double-credit.
 */

import { createHash } from "node:crypto";

import type { Request, Response } from "express";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "../db";
import { creditNoteTag, isDuplicateCreditMarker, isUniqueViolation } from "../idempotency";
import { users, wallets, transactions, virtualAccounts, webhookLogs, webhookQueue, bankTransfers, securityEvents } from "@workspace/db";
import { storage } from "../storage";
// `flutterwave.toKobo` wraps `money.toKobo` and rethrows as FlutterwaveError, so mixing them is safe.
import { toKobo } from "../flutterwave";
import { subKobo, koboToNumber } from "../money";
import { postPlatformPair } from "../ledgerPost";
import { computeInboundFee } from "../fees";
import { assessInboundOrigin, recordInboundOrigin, type OriginDecision } from "../transactions/inboundOrigin";
import { logSecurityEvent, getClientIp } from "../securityTelemetry";
import { balanceCapForWallet } from "../limits";
import { parsePsbUpgradedTier } from "../psb-format";
import { billKindFromReference, transactionIdFromBillReference } from "../psb-bills";
import { encodeQueuePayload, meterTokenFingerprint } from "./webhookQueuePayload";
// Statically imported, unlike email/sms below: it has no heavy transport client and is on every credit's hot path.
import { notifyUser } from "../notifications/notifyUser";
import { meterTokenToStore } from "../electricityToken";

/**
 * Fallback tier for a successful 9PSB §6a `wallet_upgrade` when the approval message does not
 * state one. `parsePsbUpgradedTier` reads "Account upgraded to tierX" first, since the same
 * endpoint also serves Tier 3.
 */
const PSB_UPGRADE_GRANTS_TIER = 2;
import type { InboundConfirmation, InboundWebhookProvider, NormalizedInboundEvent } from "./InboundWebhookProvider";

// KYC receiving caps come from ../limits so they match the rest of the system.

/**
 * Exact amount comparison in integer minor units, never float equality.
 *
 * One side missing counts as a mismatch, so a confirmation without an amount is flagged.
 * Both sides missing is not.
 */
function amountsDiffer(a: string | undefined, b: string | undefined): boolean {
  if (!a && !b) return false;
  if (!a || !b) return true;
  try {
    return toKobo(a) !== toKobo(b);
  } catch {
    return true; // unparseable, so treat as a mismatch and log
  }
}

export async function handleInboundWebhook(
  provider: InboundWebhookProvider,
  req: Request & { rawBody?: unknown },
  res: Response,
): Promise<void> {
  const tag = `[${provider.name} Webhook]`;

  const ctx = {
    headers: req.headers as Record<string, string | string[] | undefined>,
    body: (req.body ?? {}) as Record<string, any>,
    rawBody: req.rawBody as Buffer | string | undefined,
    query: (req.query ?? {}) as Record<string, any>,
  };

  // 1. Receipt log, written before auth so rejected deliveries are still visible.
  /*
   * References are read with shallow literal keys rather than `provider.parse()`, because parsing
   * must not run on an unauthenticated body. 9PSB has a short flat shape (`nipsessionid`) and a long
   * nested one (`transaction.externalreference`); `data.*` covers Flutterwave.
   */
  /*
   * A 9PSB §9b account-upgrade body (`{accountNumber, status, message}`, see
   * docs/9psb-tier2-lifecycle.md) carries none of the inflow references, so it gets its own key.
   * Anything else falls back to a body digest, so every delivery gets a receipt whatever its shape.
   *
   * Keep the `receipt_` prefix: `admin/transactionTrace.ts` strips it when correlating references.
   */
  let receiptLogId: number | null = null;
  const naturalRef =
    ctx.body?.nipsessionid ??
    /* Both spellings, because `parse()` accepts both and 9PSB's docs use each in places. */
    ctx.body?.transaction?.externalreference ??
    ctx.body?.transaction?.externalReference ??
    ctx.body?.data?.tx_ref ??
    ctx.body?.data?.reference ??
    ctx.body?.orderref ??
    /*
     * §9b account upgrade. Same key the idempotency mutex uses, so the receipt and mutex rows match.
     */
    (ctx.body?.accountNumber && ctx.body?.status
      ? `upgrade:${ctx.body.accountNumber}:${ctx.body.status}`
      : undefined);

  const earlyRef = String(
    naturalRef ??
      /*
       * Nothing recognisable. A content digest still gives a stable, dedupable key, so an unknown
       * shape is still recorded.
       */
      `nokey:${createHash("sha256")
        .update(JSON.stringify(ctx.body ?? {}))
        .digest("hex")
        .slice(0, 32)}`,
  );
  console.log(
    `${tag} ⬇ Received — event=${ctx.query?.event ?? ctx.body?.event ?? "?"} ref=${earlyRef} ip=${getClientIp(req as any)}`,
  );
  /*
   * Unconditional: `earlyRef` always has a value, so every delivery gets a receipt.
   */
  /*
   * Upsert, so a redelivery updates the receipt to its latest status instead of leaving the first
   * delivery's status (for example `rejected_bad_auth`) in place. This row is not a lock; the mutex
   * row below provides exactly-once.
   */
  try {
    const [row] = await db
      .insert(webhookLogs)
      .values({
        provider: provider.name,
        eventRef: `receipt_${earlyRef}`,
        eventType: String(ctx.query?.event ?? ctx.body?.event ?? ""),
        status: "received",
      })
      .onConflictDoUpdate({
        target: [webhookLogs.provider, webhookLogs.eventRef],
        set: {
          status: "received",
          eventType: String(ctx.query?.event ?? ctx.body?.event ?? ""),
          processedAt: new Date(),
        },
      })
      .returning({ id: webhookLogs.id });
    receiptLogId = row?.id ?? null;
  } catch {
    /* A receipt is evidence, not a gate: if it cannot be written the delivery still proceeds. */
  }
  const markReceipt = async (status: string) => {
    if (!receiptLogId) return;
    await db.update(webhookLogs).set({ status }).where(eq(webhookLogs.id, receiptLogId)).catch(() => {});
  };

  try {
    // 2. Authenticate, failing closed.
    if (!provider.authenticate(ctx)) {
      console.warn(`${tag} Rejected — authentication failed`);
      await markReceipt("rejected_bad_auth");
      /*
       * Record the reason in the audit trail, since logs rotate. `describeAuthFailure` is secret-free
       * by contract: reasons, match booleans and lengths only.
       */
      let why = "";
      try {
        why = provider.describeAuthFailure?.(ctx) ?? "";
      } catch {
        /* diagnosis must never be the reason a rejection is not recorded */
      }
      logSecurityEvent("webhook_signature_fail", {
        ipAddress: getClientIp(req as any),
        endpoint: `/api/webhooks/${provider.name}`,
        details:
          `${provider.name} inbound webhook authentication failed` + (why ? ` — ${why}` : ""),
      });
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }
    await markReceipt("auth_ok");

    const evt = provider.parse(ctx);

    /*
     * A payload we cannot classify that carries an amount.
     *
     * Answered with a retryable 503 rather than an ack, so the provider keeps the notification in its
     * retry queue while someone works out the shape. Acking would lose the deposit silently.
     * Not quarantined: `quarantineInboundCredit` holds provider-confirmed amounts only, and this one
     * is unconfirmed. The receipt row and a critical alert are the record.
     */
    if (evt.kind === "unrecognised") {
      await markReceipt("unrecognised_money");
      console.error(
        `${tag} UNRECOGNISED money-bearing payload — refusing to ack. ` +
        `ref=${evt.providerRef} claimedAmount=${evt.amount ?? "?"} keys=${Object.keys(ctx.body ?? {}).join(",")}`,
      );
      logSecurityEvent("webhook_unrecognised_money", {
        ipAddress: getClientIp(req as any),
        endpoint: `/api/webhooks/${provider.name}`,
        details:
          `${provider.name} sent a payload that could not be classified but states an amount ` +
          `(claimed ${evt.amount ?? "unknown"}, ref ${evt.providerRef}, keys: ` +
          `${Object.keys(ctx.body ?? {}).join(", ")}). Not acked, so the provider will retry. ` +
          `No wallet was credited.`,
      });
      res.status(503).json({
        success: false,
        message: "Notification not understood — please retry.",
      });
      return;
    }

    /*
     * A classified money event with no usable reference. Never ack money without a durable key: an
     * empty `providerRef` would otherwise fall into the `ignored` branch below and be acked with
     * nothing credited. Providers now derive a digest, so this guards providers added later.
     * Answered 503 and not quarantined, for the same reasons as the `unrecognised` branch.
     */
    const claimsMoney = Number.isFinite(Number(evt.amount)) && Number(evt.amount) > 0;
    if (!evt.providerRef && claimsMoney && evt.kind !== "ignored") {
      await markReceipt("money_without_reference");
      console.error(
        `${tag} MONEY-BEARING ${evt.kind} with NO reference — refusing to ack. ` +
          `claimedAmount=${evt.amount} keys=${Object.keys(ctx.body ?? {}).join(",")}`,
      );
      logSecurityEvent("webhook_money_without_reference", {
        ipAddress: getClientIp(req as any),
        endpoint: `/api/webhooks/${provider.name}`,
        details:
          `${provider.name} sent a ${evt.kind} claiming ${evt.amount} with no reference we can key ` +
          `on, so it cannot be deduplicated or requeried. NOT acked, so the provider will retry. ` +
          `No wallet was credited and nothing was quarantined — the amount is unconfirmed. Keys: ` +
          `${Object.keys(ctx.body ?? {}).join(", ")}.`,
      });
      res.status(503).json({
        success: false,
        message: "Notification carries no reference — please retry.",
      });
      return;
    }

    if (evt.kind === "ignored" || !evt.providerRef) {
      await markReceipt("ignored");
      res.status(200).json(provider.ack(evt));
      return;
    }

    // 3. Idempotency mutex.
    let webhookLogId: number | null = null;
    try {
      const [row] = await db
        .insert(webhookLogs)
        .values({
          provider: provider.name,
          eventRef: evt.providerRef,
          eventType: evt.kind,
          status: "pending",
        })
        .returning({ id: webhookLogs.id });
      webhookLogId = row?.id ?? null;
    } catch (mutexErr: any) {
      /*
       * Only a unique violation means "the ref is taken". Any other error means the mutex is broken:
       * answer 500 so the provider retries (9PSB up to 5 times) and nothing is credited or acked.
       * Treating it as a duplicate would either drop the deposit or process without a mutex.
       */
      if (!isUniqueViolation(mutexErr)) {
        console.error(
          `${tag} ⛔ Could not claim the idempotency mutex for ref=${evt.providerRef} and it was ` +
            `NOT a duplicate: ${mutexErr?.code ?? "?"} ${mutexErr?.message ?? mutexErr}. Refusing ` +
            "to process without a mutex — answering 500 so the provider retries.",
        );
        await markReceipt("mutex_error");
        if (!res.headersSent) {
          res.status(500).json({ success: false, message: "Temporarily unable to process" });
        }
        return;
      }

      // The ref is taken. Usually a genuine redelivery (9PSB §9a says to answer success), but a stale
      // `pending` row is also what an attempt looks like if the process died before crediting.
      // Reclaiming stale rows lets provider retries recover those.
      const reclaimed = await reclaimAbandonedMutex(provider.name, evt.providerRef, tag);
      if (!reclaimed) {
        console.log(`${tag} Duplicate event — already processed ref: ${evt.providerRef}`);
        /*
         * Record the redelivery so normal provider retries can be counted and told apart from replayed
         * webhooks. Severity is "low" rather than the type's "high" default so routine retries do not
         * email the administrator.
         */
        logSecurityEvent("webhook_replay_attempt", {
          severity: "low",
          ipAddress: getClientIp(req as any),
          endpoint: `/api/webhooks/${provider.name}`,
          details:
            `${provider.name} re-delivered ${evt.kind} ref=${evt.providerRef}, which is already ` +
            "settled. Answered success without reprocessing.",
        }).catch(() => {});
        res.status(200).json(provider.ack(evt));
        return;
      }
      webhookLogId = reclaimed;
    }

    /*
     * The replay record is written before the ack, and a failure to write it refuses the delivery
     * with 500. After the ack the provider will not redeliver, so this row is the only way to recover
     * if the process dies before `processInboundEvent` finishes. On failure nothing is credited, the
     * mutex is released, and 9PSB retries (10 attempts, WaaS v3.1 §9).
     *
     * `encodeQueuePayload` throws if `KYC_ENCRYPTION_KEY` is missing; that also lands here, so an
     * unencryptable meter token is neither stored nor dropped.
     */
    let queueItemId: number | null = null;
    try {
      const [q] = await db
        .insert(webhookQueue)
        .values({
          provider: provider.name,
          // Replay-sufficient, with sensitive fields encrypted at rest. See webhookQueuePayload.ts.
          payload: encodeQueuePayload(evt),
          headers: JSON.stringify({ auth: "[redacted]" }),
          status: "processing",
        })
        .returning({ id: webhookQueue.id });
      queueItemId = q?.id ?? null;
      if (!queueItemId) throw new Error("webhook_queue insert returned no id");
    } catch (queueErr: any) {
      console.error(
        `${tag} ⛔ Could not write the durable replay record for ref=${evt.providerRef}: ` +
          `${queueErr?.message ?? queueErr}. Refusing to ack — nothing was credited and the ` +
          "provider will retry.",
      );
      await markReceipt("queue_unavailable");
      // Release the mutex so the provider's retry is not answered "duplicate, success".
      if (webhookLogId) {
        await db
          .update(webhookLogs)
          .set({
            status: "failed",
            eventRef: `released:${Date.now()}:${evt.providerRef}`,
            eventType: `${evt.kind}:queue_unavailable`.slice(0, 120),
          })
          .where(eq(webhookLogs.id, webhookLogId))
          .catch(() => {});
      }
      await logSecurityEvent("webhook_queue_unavailable", {
        severity: "critical",
        endpoint: `/api/webhooks/${provider.name}`,
        details:
          `${provider.name} delivered ${evt.kind} ref=${evt.providerRef} but the durable replay ` +
          `record could not be written (${queueErr?.message ?? queueErr}). The delivery was ` +
          "REFUSED with 500 so the provider retries. Nothing was credited.",
      }).catch(() => {});
      if (!res.headersSent) {
        res.status(500).json({ success: false, message: "Temporarily unable to process" });
      }
      return;
    }

    /**
     * Settle the mutex row.
     *
     * `processed` and `skipped` are terminal and keep the ref locked so a redelivery cannot
     * re-credit. `failed` renames the ref (keeping the row and reason) so the provider's retry can
     * process the event. Re-crediting is still guarded by the creditNoteTag() check and
     * creditWallet's conditional update.
     */
    const markLog = async (status: "processed" | "failed" | "skipped", reason?: string) => {
      if (!webhookLogId) return;
      if (status === "failed") {
        await db
          .update(webhookLogs)
          .set({
            status: "failed",
            // Suffixed so (provider, event_ref) is free again while the row and reason remain.
            eventRef: `released:${Date.now()}:${evt.providerRef}`,
            eventType: reason ? `${evt.kind}:${reason}`.slice(0, 120) : evt.kind,
          })
          .where(eq(webhookLogs.id, webhookLogId))
          .catch(() => {});
        console.warn(
          `${tag} ⚠ Released mutex for ref=${evt.providerRef} (${reason ?? "unknown"}) — ` +
            `NOT credited. A provider retry can now reprocess it.`,
        );
        return;
      }
      await db.update(webhookLogs).set({ status }).where(eq(webhookLogs.id, webhookLogId)).catch(() => {});
    };
    const markQueue = async (status: "done" | "failed", error?: string) => {
      if (!queueItemId) return;
      await db
        .update(webhookQueue)
        .set({
          status,
          processedAt: status === "done" ? new Date() : undefined,
          lastError: error ?? null,
          attempts: sql`${webhookQueue.attempts} + 1`,
        })
        .where(eq(webhookQueue.id, queueItemId))
        .catch(() => {});
    };

    // 4. Ack in the provider's required shape. The receipt, mutex and replay record are all written
    // by now, so the ack is safe.
    res.status(200).json(provider.ack(evt));

    // 5+. Async confirm, then credit. Fire-and-forget so the provider does not wait on a wallet lock.
    // If the process dies here, `replayInboundWebhookQueue` picks up the `processing` queue row once
    // it passes the orphan window.
    setImmediate(() => {
      void processInboundEvent({ provider, evt, tag, markLog, markQueue });
    });
  } catch (err: any) {
    console.error(`${tag} Sync error:`, err?.stack ?? err?.message);
    // Ack anyway so the provider does not retry-storm a bug on our side.
    if (!res.headersSent) res.status(200).json(provider.ack());
  }
}

/**
 * The post-ack money pipeline, called by the live delivery and by `replayInboundWebhookQueue`.
 *
 * Replay is safe because `provider.confirm(evt)` runs here on every attempt, so no path credits
 * from a stored amount. Running twice for one reference is a no-op thanks to the `creditNoteTag`
 * lookup, the unique credit marker (`isDuplicateCreditMarker`) and `creditWallet`'s conditional
 * update.
 */
export async function processInboundEvent(opts: {
  provider: InboundWebhookProvider;
  evt: NormalizedInboundEvent;
  tag: string;
  markLog: (status: "processed" | "failed" | "skipped", reason?: string) => Promise<void>;
  markQueue: (status: "done" | "failed", error?: string) => Promise<void>;
}): Promise<void> {
  const { provider, evt, tag, markLog, markQueue } = opts;
  try {
    /*
     * VAS meter token: no money moves here. Handled first and returns, so it never reaches
     * `confirm()` or a credit. The vend was ours and already debited; the reconciler decides its
     * status by requery, since 9PSB callbacks are only Basic Auth protected. This only stores the
     * token, because `billspayment/status` does not return one.
     */
    if (evt.kind === "meter_token") {
      await applyMeterToken(evt, tag, markLog, markQueue);
      return;
    }

    // Account-upgrade notifications move no money.
    if (evt.kind === "account_upgrade") {
      const confirmation = await provider.confirm(evt).catch(() => null);
      if (!confirmation?.confirmed) {
        console.warn(`${tag} Upgrade not confirmed for ${evt.accountNumber} — ignoring`);
        await markLog("skipped");
        await markQueue("done");
        return;
      }
      /*
       * The webhook body reports a final outcome but 9PSB's status API still shows the review open.
       * The status API is authoritative, so no tier is granted. The delivery is marked failed and an
       * alert raised, so it shows in the dead-letter view and the released ref lets 9PSB's retry
       * promote the customer once the status API catches up. Nothing else polls `upgrade_status`.
       */
      const bodyStatus = evt.upgradeStatus;
      const apiStatus = confirmation.upgradeStatus ?? bodyStatus;
      if (isTerminalUpgradeOutcome(bodyStatus) && !isTerminalUpgradeOutcome(apiStatus)) {
        console.error(
          `${tag} Upgrade disagreement for ${evt.accountNumber}: webhook said ` +
            `"${bodyStatus}" but upgrade_status said "${apiStatus}". No tier granted.`,
        );
        await logSecurityEvent("kyc_upgrade_status_disagreement", {
          userId: evt.accountNumber ? await userIdForAccount(evt.accountNumber) : null,
          endpoint: "webhook:9psb:account-upgrade",
          details:
            `9PSB's §9b webhook reported "${bodyStatus}" for account ${evt.accountNumber}, ` +
            `but their upgrade_status API reported "${apiStatus}". The status API is treated ` +
            `as authoritative, so NO tier was granted. If the webhook was right, this ` +
            `customer is approved at 9PSB and still on their old tier — re-check ` +
            `upgrade_status for this account and apply the outcome manually. Likely a ` +
            `read-after-write lag between their notification and their status API.`,
        });
        await markLog("failed", "upgrade status disagreement");
        await markQueue("failed", "upgrade status disagreement");
        return;
      }

      // Prefer the status from the provider's status API over the unverified webhook body.
      await applyAccountUpgrade({ ...evt, upgradeStatus: apiStatus }, tag);
      await markLog("processed");
      await markQueue("done");
      return;
    }

    /*
     * Reversal of an outbound payout, applied only after `confirm()`. The callback has no signature,
     * so `confirm()` runs a §8 TSQ and confirms only when 9PSB says the payout failed.
     * Throws: indeterminate, released and replayable. Not confirmed: refused and alerted.
     * Confirmed: apply the reversal.
     */
    if (evt.kind === "reversal") {
      let reversalConfirmation;
      try {
        reversalConfirmation = await provider.confirm(evt);
      } catch (err: any) {
        console.error(
          `${tag} Reversal for ${evt.providerRef} could NOT be verified with the provider ` +
            `(${err?.message ?? err}) — nothing returned. Released for retry.`,
        );
        await markLog("failed", "reversal_confirm_failed");
        await markQueue("failed", err?.message ?? "reversal TSQ indeterminate");
        return;
      }

      if (!reversalConfirmation.confirmed) {
        /*
         * The TSQ says the payout succeeded, or there was no reference to verify. This could be a
         * provider inconsistency or misuse of the Basic Auth credential, so alert at critical and mark
         * failed for the dead-letter view.
         */
        console.error(
          `${tag} ⛔ REVERSAL REFUSED for ${evt.providerRef}: ${reversalConfirmation.message ?? "unconfirmed"}`,
        );
        await alertOncePerReference("transfer_reversal_unconfirmed", evt.reversalOriginalRef ?? evt.providerRef, {
          severity: "critical",
          endpoint: `/api/webhooks/${provider.name}`,
          details:
            `A reversal notification for payout ref ${evt.reversalOriginalRef ?? evt.providerRef} ` +
            `was REFUSED and no money was returned. ${reversalConfirmation.message ?? "Unconfirmed."} ` +
            `The claimed amount was ₦${evt.amount ?? "unknown"}. If 9PSB genuinely reversed this ` +
            "payout, resolve it through the admin refund queue after re-checking TSQ. If they did " +
            "not, treat this as an attempt to withdraw money using the webhook credential and " +
            "rotate PSB_WEBHOOK_PASSWORD.",
        });
        await markLog("failed", "reversal_refused");
        await markQueue("failed", reversalConfirmation.message ?? "reversal not confirmed by provider");
        return;
      }

      console.log(
        `${tag} Reversal for ${evt.providerRef} verified with the provider: ` +
          `${reversalConfirmation.message ?? "confirmed"}`,
      );
      const applied = await applyPayoutReversal(evt, tag);
      if (!applied.matched) {
        /*
         * Provider-confirmed failed payout that we cannot match to one of ours. Record it as a
         * queryable exception, like an unattributable inflow.
         */
        await alertOncePerReference("transfer_reversal_unmatched", applied.ref ?? evt.providerRef, {
          severity: "critical",
          endpoint: `/api/webhooks/${provider.name}`,
          details:
            `9PSB confirmed a reversal of payout ref ${applied.ref ?? evt.providerRef} ` +
            `(claimed ₦${evt.amount ?? "unknown"}) but it matches no bank_transfer on this ` +
            "platform. The funds are returning to PulsePay and no customer has been credited. " +
            "Reconcile against 9PSB's statement before crediting anyone — do NOT credit on the " +
            "strength of this notification alone.",
        });
        await markLog("failed", "reversal_unmatched");
        await markQueue("failed", `reversal matched no transfer: ${applied.ref ?? "no ref"}`);
        return;
      }
      await markLog("processed");
      await markQueue("done");
      return;
    }

    // 5. Mandatory server-to-server confirmation.
    let confirmation;
    try {
      confirmation = await provider.confirm(evt);
    } catch (err: any) {
      // Indeterminate, so never credit.
      console.error(
        `${tag} Confirmation FAILED for ${evt.providerRef} — wallet NOT credited. ` +
          `Manual reconciliation required.\n${err?.stack ?? err?.message}`,
      );
      await markLog("failed", "confirm_failed");
      await markQueue("failed", err?.message);
      return;
    }

    if (!confirmation.confirmed) {
      console.warn(
        `${tag} Provider did not confirm ${evt.providerRef} (${confirmation.message ?? "no reason"}) — NOT credited.`,
      );
      await markLog("skipped");
      await markQueue("done");
      return;
    }

    /*
     * 6. Only the provider's confirmed amount may be credited. There is no fallback to the webhook
     * amount: 9PSB webhooks use Basic Auth, so the body amount is caller-chosen. An inflow we cannot
     * price independently is marked failed for reconciliation.
     */
    const authoritativeAmount = confirmation.amount;
    if (!authoritativeAmount) {
      console.error(
        `${tag} Provider confirmed ${evt.providerRef} but returned no amount — NOT credited. ` +
          `The webhook said ₦${evt.amount ?? "nothing"}; that is not authority to credit. ` +
          `Manual reconciliation required.`,
      );
      await markLog("failed", "no_confirmed_amount");
      await markQueue("failed", "provider confirmed without an amount");
      return;
    }
    if (amountsDiffer(confirmation.amount, evt.amount)) {
      console.warn(
        `${tag} ⚠ AMOUNT MISMATCH ref=${evt.providerRef} ` +
          `webhook=₦${evt.amount ?? "none"} confirmed=₦${confirmation.amount} — crediting CONFIRMED amount.`,
      );
    }

    let amount: number;
    try {
      amount = toKobo(authoritativeAmount) / 100;
    } catch {
      console.error(`${tag} Unparseable amount "${authoritativeAmount}" — NOT credited.`);
      await markLog("failed", "unparseable_amount");
      await markQueue("failed", "unparseable amount");
      return;
    }
    if (!(amount > 0)) {
      await markLog("skipped");
      await markQueue("done");
      return;
    }

    // Resolve the owning user.
    const attribution = await resolveBeneficiary(evt, tag, confirmation);
    if (attribution.reason) {
      /*
       * Confirmed money we cannot attribute to a user. Send it to the suspense account with the amount,
       * destination, sender details and reason. It is not credited; a human decides.
       */
      const held = await storage
        .quarantineInboundCredit({
          provider: provider.name,
          providerRef: evt.providerRef,
          eventKind: evt.kind,
          // The provider-confirmed figure is the only authoritative one.
          amount,
          accountNumber: evt.accountNumber ?? null,
          reason: attribution.reason,
          senderName: evt.senderName ?? null,
          senderAccountNumber: evt.senderAccountNumber ?? null,
          senderBank: evt.senderBank ?? null,
        })
        .catch((qErr: any) => {
          /*
           * Quarantine failed. Do not credit; log loudly and still release the ref so a retry can record it.
           */
          console.error(
            `${tag} ⛔⛔ Could not quarantine unattributable credit ref=${evt.providerRef} ` +
              `amount=₦${amount}: ${qErr?.message ?? qErr}. THIS MONEY IS UNRECORDED.`,
          );
          return null;
        });

      console.error(
        `${tag} ⛔ Could not attribute ${evt.providerRef} (₦${amount}) to a user ` +
          `(${attribution.reason}) — HELD in quarantine${held ? ` #${held.id}` : ""} for manual ` +
          "reconciliation. Nothing was credited.",
      );

      /*
       * Alert on the first quarantine only. The released ref means retries keep arriving, and
       * `firstTime` comes from the quarantine row's attempt counter.
       */
      if (held?.firstTime) {
        await logSecurityEvent("inbound_credit_quarantined", {
          severity: "critical",
          endpoint: `/api/webhooks/${provider.name}`,
          details:
            `₦${amount} arrived for account ${evt.accountNumber ?? "unknown"} ` +
            `(ref ${evt.providerRef}, ${attribution.reason}) and could not be attributed to ` +
            `exactly one customer. Held as quarantine #${held.id}. Nothing was credited — ` +
            "resolve it at GET /api/admin/credit-quarantine.",
        }).catch(() => {});
      }

      await markLog("failed", attribution.reason);
      await markQueue("failed", `quarantined: ${attribution.reason}`);
      return;
    }
    const userId = attribution.userId;

    // Second idempotency layer, shared with the card redirect-callback path because both derive the
    // marker from creditNoteTag().
    const noteTag = creditNoteTag({
      kind: evt.kind,
      provider: provider.name,
      reference: evt.providerRef,
    });
    const already = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(eq(transactions.note, noteTag))
      .limit(1);
    if (already.length) {
      console.log(`${tag} Already credited via another path — ref ${evt.providerRef}`);
      await markLog("processed");
      await markQueue("done");
      return;
    }

    const wallet = await storage.getWallet(userId);
    if (!wallet) {
      /*
       * A known customer with no wallet row, holding provider-confirmed money. Quarantine it and release
       * the ref so a retry can settle it once the wallet exists. `resolveQuarantinedCredit` can release
       * it via `creditedUserId`.
       */
      await holdConfirmedMoney({
        providerName: provider.name,
        evt,
        amount,
        reason: "wallet_not_found",
        tag,
        operatorAction:
          `Customer ${userId} is identified but has no wallet row, so there is nowhere to ` +
          "credit this. Provision their wallet, then release this hold to them.",
      });
      await markLog("failed", "wallet_not_found");
      await markQueue("failed", "wallet not found");
      return;
    }

    /*
     * Who sent it, decided before pricing. A credit proven to come from another PulsePay customer is
     * priced by the PulsePay rule (pricing.ts), not the inbound fee below. If it cannot be assessed,
     * it is treated as an ordinary bank credit.
     */
    let assessedOrigin: OriginDecision | null = null;
    if (evt.kind === "bank_credit") {
      assessedOrigin = await assessInboundOrigin({
        recipientUserId: userId,
        grossAmount: amount,
        destinationAccount: evt.accountNumber,
        senderName: evt.senderName,
        senderAccountNumber: evt.senderAccountNumber,
        senderBank: evt.senderBank,
        providerRef: evt.providerRef,
      }).catch(() => null);
    }

    // Module 1: inbound funding fee from other banks (0 unless an admin enables it).
    const inboundFee = assessedOrigin?.peerKind === "pulsepay" ? 0 : await computeInboundFee(amount);
    // Integer kobo, so the credit and revenue row reconcile against the gross.
    const netCredit = koboToNumber(subKobo(toKobo(amount), toKobo(inboundFee)));

    /*
     * 6b. Post No Debit: hold the credit in escrow instead of banking it. Money in the spendable
     * balance is commingled, and payouts or fees could draw on funds that may have to go back to the
     * sender. Reuses `inbound_credit_quarantine`, whose UNIQUE (provider, provider_ref) makes
     * redeliveries idempotent and whose resolve path releases funds once PND is lifted. Runs after
     * attribution and the duplicate check, and before the fee and cap.
     */
    const [pndUser] = await db
      .select({ pndRestrictedAt: users.pndRestrictedAt })
      .from(users)
      .where(eq(users.id, userId));

    if (pndUser?.pndRestrictedAt) {
      const held = await storage
        .quarantineInboundCredit({
          provider: provider.name,
          providerRef: evt.providerRef,
          eventKind: evt.kind,
          // The provider-confirmed gross amount. No inbound fee is taken on money we are not crediting.
          amount,
          accountNumber: evt.accountNumber ?? null,
          reason: "pnd_restricted",
          senderName: evt.senderName ?? null,
          senderAccountNumber: evt.senderAccountNumber ?? null,
          senderBank: evt.senderBank ?? null,
        })
        .catch((err: any) => {
          console.error(
            `${tag} ⛔ PND hold could NOT be recorded for ref=${evt.providerRef} user=${userId}: ` +
              `${err?.message ?? err}`,
          );
          return null;
        });

      if (!held) {
        /*
         * The escrow row did not persist, so release the ref rather than marking it skipped. A locked ref
         * would answer the retry as a duplicate and drop the deposit.
         */
        await markLog("failed", "pnd_hold_unrecorded");
        await markQueue("failed", "PND hold could not be recorded");
        return;
      }

      await logSecurityEvent("pnd_enforced", {
        userId,
        details:
          `Inbound ${evt.kind} of ₦${amount} held in escrow (quarantine #${held.id}) — ` +
          `account is under Post No Debit`,
      }).catch(() => {});

      /*
       * Terminal `skipped`: the money is recorded in escrow, so the ref stays locked and a redelivery
       * is a duplicate.
       */
      console.warn(
        `${tag} ⏸ PND HOLD ref=${evt.providerRef} user=${userId} amount=₦${amount} ` +
          `→ escrow #${held.id}, NOT credited.`,
      );
      await markLog("skipped", "pnd_held");
      await markQueue("done", `held in escrow #${held.id} — account under PND`);
      return;
    }

    // 7. Credit once, under lock, with the balance cap enforced.
    /*
     * `balanceCapForWallet` honours `premium_vip_balance_uncapped`, matching the debit path and the
     * internal-transfer recipient leg.
     */
    const capLimit = await balanceCapForWallet(db, wallet.id);

    let updated;
    try {
      updated = await storage.creditWallet(
        wallet.id,
        netCredit,
        noteTag,
        evt.kind === "card_credit" ? "card_funding" : "funding",
        { gatewayReference: evt.providerRef, capLimit },
      );
    } catch (err: any) {
      if (err?.message === "CAP_EXCEEDED") {
        console.error(
          `${tag} ⛔ CAP BREACH ref=${evt.providerRef} user=${userId} ` +
            `tierCap=₦${capLimit} netCredit=₦${netCredit} — NOT credited, held for reconciliation.`,
        );
        /*
         * Confirmed money for a known owner that would breach their balance cap. Quarantine it so someone
         * can upgrade the tier or return it. Held on the gross amount, since no fee is taken on money we
         * are not banking.
         */
        await holdConfirmedMoney({
          providerName: provider.name,
          evt,
          amount,
          reason: "cap_exceeded",
          tag,
          operatorAction:
            `Crediting ₦${netCredit} would breach customer ${userId}'s KYC balance cap of ` +
            `₦${capLimit}. Either upgrade their tier and release this hold, or return the ` +
            "money to the sender. Do not part-credit it.",
        });
        await markLog("failed", "cap_exceeded");
        await markQueue("failed", "CAP_EXCEEDED");
        return;
      }
      /*
       * The credit-marker unique index refused the insert, so this deposit was already credited by the
       * card redirect path or a concurrent delivery. The `already` SELECT cannot exclude a concurrent
       * writer; the index decides. Mark `processed` so the ref stays locked, otherwise retries loop.
       */
      if (isDuplicateCreditMarker(err)) {
        console.log(
          `${tag} Credit marker already present for ref=${evt.providerRef} — another path ` +
            "credited it first. Treating as processed; no second credit.",
        );
        await markLog("processed");
        await markQueue("done");
        return;
      }
      throw err;
    }

    /*
     * 8. The fee row. The wallet is already credited and committed, so a failure here must not fail
     * the delivery (that would release the ref). It settles as `processed` and raises a critical
     * alert with the figures needed to post the fee by hand. Not quarantined, because this money
     * has already reached the customer.
     */
    if (inboundFee > 0) {
      /*
       * Journal the fee as `DR cash:in_transit:psb / CR income:fees`, so with the trigger's net posting
       * the books show the gross that arrived. Keyed on the provider reference so a redelivery cannot
       * book it twice. Non-fatal, like the revenue row.
       */
      await postPlatformPair({
        ref: `inbound:fee:${evt.providerRef}`,
        kind: "inbound_fee",
        debitCode: "cash:psb:float",
        creditCode: "income:fees",
        amountMinor: toKobo(inboundFee),
        sourceTable: "platform_revenue",
        sourceId: String(evt.providerRef),
        metadata: { provider_ref: evt.providerRef, gross: amount, net: netCredit },
      });

      try {
        await storage.recordRevenue(
          "inbound_fee",
          inboundFee,
          evt.providerRef,
          `Inbound funding fee on ₦${amount} (net credited ₦${netCredit})`,
        );
      } catch (feeErr: any) {
        console.error(
          `${tag} ⛔ Wallet credited but the inbound fee row FAILED for ref=${evt.providerRef}: ` +
            `${feeErr?.message ?? feeErr}. gross=₦${amount} fee=₦${inboundFee} net=₦${netCredit}. ` +
            "The customer is correct; platform revenue is understated until this is posted.",
        );
        await logSecurityEvent("inbound_fee_unrecorded", {
          severity: "critical",
          userId,
          endpoint: `/api/webhooks/${provider.name}`,
          details:
            `Inbound credit ref ${evt.providerRef} was credited correctly to customer ${userId} ` +
            `(gross ₦${amount}, fee ₦${inboundFee}, net ₦${netCredit}) but the platform_revenue ` +
            `row could not be written: ${feeErr?.message ?? feeErr}. The customer is NOT affected ` +
            "and must not be re-credited. Post the missing inbound_fee revenue row of " +
            `₦${inboundFee} against reference ${evt.providerRef} to bring revenue back in line.`,
        }).catch(() => {});
      }
    }

    /*
     * 9. Who it came from. Runs after the credit and fee commit and moves no money, so failure must not
     * affect the delivery. See transactions/inboundOrigin.ts.
     */
    let origin: OriginDecision | null = null;
    const creditTxId = Number(updated?.transaction?.id);
    if (evt.kind === "bank_credit" && Number.isSafeInteger(creditTxId) && creditTxId > 0) {
      try {
        origin = await recordInboundOrigin({
          creditTransactionId: creditTxId,
          recipientUserId: userId,
          grossAmount: amount,
          destinationAccount: evt.accountNumber,
          senderName: evt.senderName,
          senderAccountNumber: evt.senderAccountNumber,
          senderBank: evt.senderBank,
          providerRef: evt.providerRef,
        }, assessedOrigin);
      } catch (originErr: any) {
        console.warn(`${tag} origin not recorded for ref=${evt.providerRef}: ${originErr?.message ?? originErr}`);
      }
    }

    // Payment-source telemetry for reconciliation (Module 4 §4).
    console.log(
      `${tag} 💰 ref=${evt.providerRef} user=${userId} sender="${evt.senderName ?? "?"}" ` +
        `senderAcct=${evt.senderAccountNumber ?? "?"} senderBank=${evt.senderBank ?? "?"} ` +
        `credited=₦${netCredit} origin=${origin?.peerKind ?? "unrecorded"}/${origin?.matchMethod ?? "-"}`,
    );
    await markLog("processed");
    await markQueue("done");

    await notifyCredit(userId, netCredit, evt, updated, origin).catch(() => {});
  } catch (err: any) {
    console.error(`${tag} Async processing error:`, err?.stack ?? err?.message);
    await markLog("failed", "exception");
    await markQueue("failed", err?.message);
  }
}

/**
 * Reclaim a mutex row abandoned by a previous attempt.
 *
 * Returns the row id to reuse when the previous attempt died before settling, or null when the
 * event was already handled. `processed` and `skipped` stay locked; a row still `pending` past the
 * grace period is reclaimed. The grace period must exceed normal processing (seconds) and fit
 * inside the provider's retry schedule.
 */
const ABANDONED_MUTEX_GRACE_MS = 5 * 60 * 1000;

async function reclaimAbandonedMutex(
  providerName: string,
  providerRef: string,
  tag: string,
): Promise<number | null> {
  const cutoff = new Date(Date.now() - ABANDONED_MUTEX_GRACE_MS);
  const [claimed] = await db
    .update(webhookLogs)
    .set({ status: "pending", processedAt: new Date() })
    .where(
      and(
        eq(webhookLogs.provider, providerName),
        eq(webhookLogs.eventRef, providerRef),
        eq(webhookLogs.status, "pending"),
        lt(webhookLogs.processedAt, cutoff),
      ),
    )
    .returning({ id: webhookLogs.id });

  if (!claimed) return null;
  console.warn(
    `${tag} Reclaimed abandoned in-flight event ref=${providerRef} — a previous ` +
      `attempt never settled. Reprocessing.`,
  );
  return claimed.id;
}

/**
 * Map an event to the owning user: bank_credit via the destination NUBAN on virtual_accounts,
 * card_credit via the userId we embedded in the charge metadata.
 */
/** Why a credit could not be attributed. Recorded on the quarantine row. */
type AttributionFailure = "no_active_account" | "ambiguous_account" | "no_beneficiary";

async function resolveBeneficiary(
  evt: NormalizedInboundEvent,
  tag: string,
  confirmation?: InboundConfirmation,
  /*
   * Discriminated on `reason`, not `userId`, because `""` is a string and `!userId` does not narrow.
   */
): Promise<{ userId: string; reason: null } | { userId: null; reason: AttributionFailure }> {
  if (evt.kind === "card_credit") {
    /*
     * The beneficiary comes from the provider's verified response, not the webhook body. Flutterwave's
     * `verif-hash` is static and not bound to the body, so `meta.userId` in the body is untrusted.
     * No fallback: an unattributable event is released for reconciliation.
     */
    const verified = confirmation?.beneficiaryUserId;
    if (verified) return { userId: String(verified), reason: null };
    console.error(
      `${tag} card_credit ${evt.providerRef} carries no provider-verified beneficiary — ` +
        `refusing to attribute it from the webhook body. Manual reconciliation required.`,
    );
    return { userId: null, reason: "no_beneficiary" };
  }

  if (!evt.accountNumber) return { userId: null, reason: "no_active_account" };

  /*
   * Attribution by account number must be unambiguous. `account_number` has no unique constraint
   * and old shared collection accounts remain, so `.limit(2)` detects duplicates and two rows send
   * the credit to manual reconciliation.
   */
  /*
   * `describeAccountOwner` reports which refusal it was (no match or several matches), so the
   * quarantine row tells the operator what to investigate.
   */
  const owner = await storage.describeAccountOwner(evt.accountNumber);
  if (owner.userId) return { userId: owner.userId, reason: null };

  /*
   * Do not match against `users.wallet_account_reference`. It holds the retired provider's
   * reference, not a NUBAN, and is not unique. An account number not owned by exactly one active
   * 9PSB account goes to manual reconciliation.
   */
  console.warn(
    `${tag} ${owner.ambiguous ? "More than one" : "No"} active 9PSB virtual account matches ` +
      `${evt.accountNumber} — manual reconciliation required. No legacy-provider fallback is ` +
      "attempted.",
  );
  return {
    userId: null,
    reason: owner.ambiguous ? "ambiguous_account" : "no_active_account",
  };
}

/**
 * A payout reversal returns the customer's money immediately.
 *
 * 9PSB reports unprompted that a debited payout did not land and the funds are back. This does not
 * credit the wallet itself: `autoReverseFailedTransfer` calls `approveTransferRefund`, the single
 * path allowed to return a transfer's money. Idempotent under 9PSB's ten retries (v3.1 §9):
 * `flagTransferForRefund` only acts on a `pending` transfer, and the `XFER-REFUND-<id>` unique
 * index refuses a second credit.
 */
/**
 * Put provider-confirmed money into the suspense register and alert once.
 *
 * Used for a known customer with no wallet row and for a credit that would breach the KYC balance
 * cap. The caller still releases the ref so a retry can settle it later. Alerts are gated on
 * `firstTime`, taken from the quarantine row's attempt count so it survives restarts.
 */
async function holdConfirmedMoney(opts: {
  providerName: string;
  evt: NormalizedInboundEvent;
  /** The provider-confirmed gross amount. Never the webhook's figure, never the net. */
  amount: number;
  reason: "wallet_not_found" | "cap_exceeded";
  tag: string;
  /** What the person reading the alert should actually do about it. */
  operatorAction: string;
}): Promise<void> {
  const { providerName, evt, amount, reason, tag, operatorAction } = opts;

  const held = await storage
    .quarantineInboundCredit({
      provider: providerName,
      providerRef: evt.providerRef,
      eventKind: evt.kind,
      amount,
      accountNumber: evt.accountNumber ?? null,
      reason,
      senderName: evt.senderName ?? null,
      senderAccountNumber: evt.senderAccountNumber ?? null,
      senderBank: evt.senderBank ?? null,
    })
    .catch((qErr: any) => {
      /*
       * The hold did not persist. Log loudly and do not credit; the caller releases the ref so a retry
       * can record it.
       */
      console.error(
        `${tag} ⛔⛔ Could not hold confirmed credit ref=${evt.providerRef} amount=₦${amount} ` +
          `(${reason}): ${qErr?.message ?? qErr}. THIS MONEY IS UNRECORDED.`,
      );
      return null;
    });

  console.error(
    `${tag} ⛔ ₦${amount} confirmed for ${evt.accountNumber ?? "unknown account"} (${reason}) — ` +
      `HELD${held ? ` as quarantine #${held.id}` : " (NOT RECORDED)"}. Nothing was credited.`,
  );

  if (held?.firstTime) {
    await logSecurityEvent("inbound_credit_quarantined", {
      severity: "critical",
      endpoint: `/api/webhooks/${providerName}`,
      details:
        `₦${amount} arrived for account ${evt.accountNumber ?? "unknown"} (ref ${evt.providerRef}, ` +
        `${reason}) and could not be banked. Held as quarantine #${held.id}. Nothing was ` +
        `credited. ${operatorAction} Resolve it at GET /api/admin/credit-quarantine.`,
    }).catch(() => {});
  }
}

/**
 * Reports whether the reversal was matched, so the caller does not mark an unmatched
 * provider-confirmed reversal as processed. The unmatched case raises a critical exception.
 */
/**
 * Raise a security event at most once per provider reference within a window.
 *
 * Reversal refusals release the ref, so 9PSB redeliver up to ten times (WaaS v3.1 §9) and the
 * queue row can be replayed up to ten more. Deduped in the database because the condition outlives
 * the process. If the check fails, alert anyway: a missed alert is worse than a duplicate.
 */
const ALERT_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

async function alertOncePerReference(
  type: "transfer_reversal_unconfirmed" | "transfer_reversal_unmatched",
  reference: string,
  event: { severity: "critical"; endpoint: string; details: string },
): Promise<void> {
  try {
    const since = new Date(Date.now() - ALERT_DEDUPE_WINDOW_MS);
    const [existing] = await db
      .select({ id: securityEvents.id })
      .from(securityEvents)
      .where(
        and(
          eq(securityEvents.type, type),
          sql`${securityEvents.details} LIKE ${`%${reference}%`}`,
          sql`${securityEvents.createdAt} > ${since.toISOString()}`,
        ),
      )
      .limit(1);
    if (existing) return;
  } catch {
    /* Could not check, so fall through and alert. */
  }
  await logSecurityEvent(type, event).catch(() => {});
}

async function applyPayoutReversal(
  evt: NormalizedInboundEvent,
  tag: string,
): Promise<{ matched: boolean; ref: string | null }> {
  const ref = evt.reversalOriginalRef ?? evt.merchantRef ?? evt.providerRef;
  if (!ref) {
    console.error(`${tag} Reversal with no usable reference — manual reconciliation required.`);
    return { matched: false, ref: null };
  }

  const legacyMatch = /^PP-XFER-(\d+)$/.exec(ref);
  const matchConditions = [
    eq(bankTransfers.gatewayReference, ref),
    ...(legacyMatch?.[1]
      ? [
          and(
            eq(bankTransfers.id, Number(legacyMatch[1])),
            or(isNull(bankTransfers.gatewayReference), eq(bankTransfers.gatewayReference, ref)),
          ),
        ]
      : []),
  ];

  const [transfer] = await db
    .select({ id: bankTransfers.id, status: bankTransfers.status, amount: bankTransfers.amount })
    .from(bankTransfers)
    .where(or(...matchConditions));

  if (!transfer) {
    // Do not guess which transfer this belongs to; a wrong match would refund the wrong customer.
    console.error(
      `${tag} REVERSAL for reference ${ref} matches no bank_transfer. ` +
        `Amount ${evt.amount ?? "?"}. MANUAL RECONCILIATION REQUIRED.`,
    );
    return { matched: false, ref };
  }

  const outcome = await storage.autoReverseFailedTransfer(
    transfer.id,
    `9PSB sent a reversal for this payout (ref ${ref})${evt.narration ? `: ${evt.narration}` : ""}. ` +
      `The funds have returned to PulsePay, so no money left. Returned automatically.`,
  );

  if (outcome && "returned" in outcome) {
    console.log(
      `${tag} Reversal matched transfer #${transfer.id} (\u20A6${transfer.amount}) — ` +
        `\u20A6${outcome.returned} returned to the customer automatically.`,
    );
  } else if (outcome) {
    /*
     * Flagged but not credited, so it stays in the admin queue with the reason;
     * `autoReverseFailedTransfer` has logged the detail.
     */
    console.error(
      `${tag} Reversal matched transfer #${transfer.id} but the automatic return did not apply — ` +
        `it is in the admin refund queue.`,
    );
  } else {
    // Already non-pending: a retry of this reversal, or already resolved. Nothing to do.
    console.log(
      `${tag} Reversal for transfer #${transfer.id} ignored — status is "${transfer.status}", ` +
        `not pending (already handled or duplicate delivery).`,
    );
  }

  /*
   * Matched: returned, flagged into the admin queue, or already terminal. Only an unidentified
   * transfer is an exception, and that returned above.
   */
  return { matched: true, ref };
}

/**
 * How one reported upgrade status should be read.
 *
 * Shared by promotion and the body-versus-status-API check so they cannot drift. 9PSB §9b uses
 * "Completed" and "Declined"; the v3 PDF used "APPROVED"; all documented spellings are accepted.
 * "SUCCESS"/"SUCCESSFUL" are pending, not approval: `upgrade_status` returns
 * `data.status: "Successful"` while `data.message` still reads "Pending".
 */
export type UpgradeOutcome = "approved" | "declined" | "pending" | "unrecognised";

/*
 * Exported for ../kycUpgradeReconciler so the poller reaches the same verdict as the webhook path.
 */
export function classifyUpgradeStatus(raw: string | null | undefined): UpgradeOutcome {
  const status = String(raw ?? "").trim().toUpperCase();
  if (!status) return "unrecognised";

  /*
   * Stage 1: exact tokens from the webhook `status` field. Highest confidence.
   */
  if (["APPROVED", "COMPLETED", "COMPLETE"].includes(status)) return "approved";
  if (["DECLINED", "REJECTED", "FAILED"].includes(status)) return "declined";
  if (["PENDING", "IN_REVIEW", "PROCESSING", "SUCCESS", "SUCCESSFUL"].includes(status)) {
    return "pending";
  }

  /*
   * Stage 2: sentences. `upgrade_status` answers in prose (e.g. "Your request is now under review"),
   * and treating normal pending prose as `unrecognised` would raise a high-severity alert every hour
   * for every customer under review.
   *
   * Order matters for safety. Refusal first, since decline reasons are free text and may contain
   * "completed". Then pending. Approval last, only via a specific phrase. A wrong decline or pending
   * is recoverable; a wrong approval is not.
   */

  // 1. Refusal.
  if (/DECLIN|REJECT|UNSUCCESSFUL|\bFAIL(ED|URE)?\b/.test(status)) return "declined";

  // 2. Still being looked at.
  if (/UNDER REVIEW|IN REVIEW|\bPENDING\b|IN PROGRESS|PROCESSING|AWAITING/.test(status)) {
    return "pending";
  }

  /*
   * 3. Approval, only from the documented message "Account upgraded to tierX". A bare "COMPLETED"
   * substring would match "INCOMPLETE" and "NOT COMPLETED".
   */
  if (/ACCOUNT UPGRADED TO TIER/.test(status)) return "approved";

  return "unrecognised";
}

/** Whether a status is a final answer, as opposed to "still under review". */
function isTerminalUpgradeOutcome(raw: string | null | undefined): boolean {
  const outcome = classifyUpgradeStatus(raw);
  return outcome === "approved" || outcome === "declined";
}

/**
 * The customer behind a 9PSB account number, or null. Used so anomaly alerts can name the customer.
 */
async function userIdForAccount(accountNumber: string): Promise<string | null> {
  /*
   * Uses the strict resolver like every other attribution here, so an ambiguous number never
   * attaches an audit record to the wrong customer.
   */
  return storage.resolveAccountOwner(accountNumber);
}

/**
 * §9b: persist the KYC tier change 9PSB reports.
 *
 * Exported so the scheduled reconciler promotes through this function and gets the same guards:
 * GREATEST() against demoting Tier 3, `ninVerified`, compliance re-rating, and the security event
 * for an unrecognised status.
 */
/**
 * Identity Vault: the NIN record is created only here (and on a synchronous wallet_upgrade
 * success), once 9PSB has approved the submission.
 *
 * The NIN recorded is the one PulsePay sent for that attempt (identity_submission_snapshots), not
 * `users.nin_encrypted`. 9PSB's notification has no submission id, so if several different NINs
 * were submitted since the last decision the vault records a REVIEW event and no record.
 * Idempotent per attempt (`upgradeDedupeKey`). `attemptAt` is captured before the tier change
 * commits. Never throws.
 */
async function recordUpgradeInIdentityVault(
  evt: NormalizedInboundEvent,
  userId: string,
  approved: boolean,
  attemptAt: Date | null,
): Promise<void> {
  try {
    const vault = await import("../identity/identityVault");
    const source = (evt as any)?.raw?.source === "kycUpgradeReconciler" ? "PROVIDER_REQUERY" : "WEBHOOK";
    const account = evt.accountNumber!;
    const providerRef = `upgrade:${account}:${attemptAt ? attemptAt.getTime() : "unknown"}`;

    if (!approved) {
      await vault.recordUnconfirmedOutcome({
        userId,
        kind: "NIN",
        providerRef,
        outcome: "FAILED",
        reasonCode: "DECLINED_BY_9PSB",
        confirmationSource: source,
        dedupeKey: vault.upgradeDedupeKey("FAILED", account, attemptAt),
      });
      await vault.refreshIdentityRecord(userId);
      return;
    }

    const snapshot = await vault.submissionSnapshot({ userId, kind: "NIN", attemptAt });
    // Same rule as the synchronous path: only a NIN-type submission verifies a NIN. A passport or
    // licence approval raises the tier (above) but records no NIN in the vault.
    if (snapshot && snapshot.idType && snapshot.idType !== "1") {
      await vault.refreshIdentityRecord(userId);
      return;
    }
    const ambiguous = await overlappingNinSubmissions(userId);
    if (!snapshot?.number || ambiguous) {
      await vault.recordUnconfirmedOutcome({
        userId,
        kind: "NIN",
        providerRef,
        outcome: "REVIEW",
        reasonCode: ambiguous ? "AMBIGUOUS_ATTEMPT" : "NO_SUBMISSION_SNAPSHOT",
        confirmationSource: source,
        dedupeKey: `${vault.upgradeDedupeKey("PASSED", account, attemptAt)}:review`,
      });
      await vault.refreshIdentityRecord(userId);
      return;
    }

    await vault.recordConfirmedVerification({
      userId,
      kind: "NIN",
      source,
      providerRef,
      dedupeKey: vault.upgradeDedupeKey("PASSED", account, attemptAt),
      submittedNumber: snapshot.number,
    });
    await vault.refreshIdentityRecord(userId);
  } catch (err: any) {
    console.error(`[IdentityVault] upgrade outcome not recorded for ${userId} (code ${err?.cause?.code ?? err?.code ?? "unknown"})`);
  }
}

/** More than one distinct NIN submitted since the last recorded Tier 2 decision for this customer. */
async function overlappingNinSubmissions(userId: string): Promise<boolean> {
  const res: any = await db.execute(sql`
    SELECT count(DISTINCT s.number_encrypted) AS attempts, array_agg(s.number_encrypted) AS numbers
      FROM identity_submission_snapshots s
     WHERE s.user_id = ${userId}
       AND s.kind = 'NIN'
       AND s.created_at > COALESCE((
             SELECT max(e.created_at) FROM identity_verification_events e
              WHERE e.user_id = ${userId} AND e.kind = 'NIN' AND e.outcome IN ('PASSED', 'FAILED')
           ), 'epoch'::timestamp)
  `);
  const rows = res?.rows ?? res ?? [];
  const numbers: string[] = (rows[0]?.numbers ?? []).filter(Boolean);
  if (numbers.length <= 1) return false;
  // Ciphertexts differ per write (random IV), so compare plaintexts.
  const { decryptPii } = await import("../piiCrypto");
  const distinct = new Set<string>();
  for (const n of numbers) {
    try {
      distinct.add(decryptPii(n));
    } catch {
      distinct.add(n);
    }
  }
  return distinct.size > 1;
}

export async function applyAccountUpgrade(evt: NormalizedInboundEvent, tag: string): Promise<void> {
  if (!evt.accountNumber) return;

  const outcome = classifyUpgradeStatus(evt.upgradeStatus);
  const approved = outcome === "approved";
  const declined = outcome === "declined";

  /*
   * PENDING is expected while the review is open: change nothing and do not warn.
   */
  if (outcome === "pending") {
    console.log(
      `${tag} Upgrade for ${evt.accountNumber} is still "${evt.upgradeStatus}" — ` +
        `no tier change. Awaiting a Completed or Declined outcome.`,
    );
    return;
  }

  const va = { userId: await userIdForAccount(evt.accountNumber) };

  if (!approved && !declined) {
    /*
     * An unrecognised status is not treated as a decline, so nothing changes. If it is a new spelling
     * of approval, customers would silently stay on Tier 1, and approval cannot be exercised in the
     * sandbox. So it is recorded as a high-severity security event. The account is resolved first so
     * the event names the user; `userId` may still be null.
     */
    console.warn(
      `${tag} Unrecognised upgrade status "${evt.upgradeStatus}" for ${evt.accountNumber} — ` +
        `leaving KYC state unchanged. Add this status if 9PSB has introduced it.`,
    );
    await logSecurityEvent("kyc_upgrade_status_unrecognised", {
      userId: va?.userId ?? null,
      endpoint: "webhook:9psb:account-upgrade",
      details:
        `9PSB reported upgrade status "${evt.upgradeStatus ?? ""}" for account ` +
        `${evt.accountNumber}${va?.userId ? "" : " (no matching virtual account)"}. ` +
        `Recognised outcomes are Completed/Complete/Approved and Declined/Rejected/Failed, ` +
        `so no tier was granted and no decline was recorded. If this is an approval ` +
        `spelling, this customer — and every other upgraded customer — is stuck on ` +
        `Tier 1: add the spelling to applyAccountUpgrade in ` +
        `src/webhooks/handleInboundWebhook.ts.` +
        (evt.upgradeMessage ? ` Provider message: "${evt.upgradeMessage}".` : ""),
    });
    return;
  }

  if (!va?.userId) {
    console.warn(`${tag} Upgrade for unknown account ${evt.accountNumber}`);
    return;
  }

  /*
   * Grant the tier 9PSB reported ("Account upgraded to tierX"), since `wallet_upgrade` serves Tier 2
   * and Tier 3. Falls back to Tier 2, which never grants more than the provider clearly reported.
   */
  const reportedTier = parsePsbUpgradedTier(evt.upgradeMessage);
  const grantedTier = reportedTier ?? PSB_UPGRADE_GRANTS_TIER;

  /*
   * Grant the tier. `GREATEST` so a late or out-of-order Tier 2 approval never demotes a customer
   * already on Tier 3.
   */
  const promotionUserId = va.userId;
  // The submission attempt this decision answers, read before the tier change commits so a
  // resubmission cannot re-label it. Vault bookkeeping only: it must never block the tier change,
  // so any failure degrades to "attempt unknown" and the vault records a REVIEW.
  let upgradeAttemptAt: Date | null = null;
  try {
    const [upgradeRequest] = await db
      .select({ requestedAt: virtualAccounts.providerUpgradeRequestedAt })
      .from(virtualAccounts)
      .where(and(eq(virtualAccounts.userId, promotionUserId), eq(virtualAccounts.accountNumber, evt.accountNumber)));
    upgradeAttemptAt = upgradeRequest?.requestedAt ?? null;
  } catch (err: any) {
    console.error(`${tag} upgrade attempt not read for the identity vault (code ${err?.cause?.code ?? err?.code ?? "unknown"}) — tier change continues`);
  }
  const cardKyc = approved ? await import("../cards/kycSync") : null;
  const updated = await db.transaction(async (tx) => {
    const [promoted] = await tx
      .update(users)
      .set({
        identityStatus: approved ? "VERIFIED" : "FAILED",
        kycRejectionReason: approved ? null : (evt.upgradeMessage ?? "Upgrade declined by 9PSB"),
        identityPendingSince: null,
        ...(approved
          ? { kycTier: sql`GREATEST(${users.kycTier}, ${grantedTier})`, ninVerified: true }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(users.id, promotionUserId))
      .returning({ kycTier: users.kycTier });
    if (approved) {
      // Promotion and outbox insertion are one commit: neither can exist without the other.
      await cardKyc!.enqueueCardKycSyncStrict(tx as any, {
        userId: promotionUserId,
        tier: grantedTier,
        reason: "psb_account_upgrade_approved",
      });
    }
    return promoted;
  });

  console.log(
    `${tag} Account upgrade ${approved ? "APPROVED" : "DECLINED"} for user ${va.userId}` +
      (approved
        ? ` — granted tier ${grantedTier} (${
            reportedTier ? "reported by 9PSB" : "default, tier not stated in message"
          }), kycTier now ${updated?.kycTier ?? "?"}`
        : ` — ${evt.upgradeMessage ?? ""}`),
  );

  await recordUpgradeInIdentityVault(evt, va.userId, approved, upgradeAttemptAt);

  if (approved) {
    // Re-derive the compliance risk rating from the new tier, otherwise the customer keeps the MEDIUM
    // rating that feeds the fraud engine's RISK_RATING_HIGH signal.
    try {
      const { applyComplianceRisk } = await import("../compliance");
      await applyComplianceRisk(va.userId);
    } catch (e: any) {
      console.error(`${tag} applyComplianceRisk failed for ${va.userId}:`, e?.message);
    }

    /*
     * Queue the card issuer's copy of the approved KYC. Covers both async paths (the §9b webhook and
     * `kycUpgradeReconciler`), and uses `grantedTier` since 9PSB can grant Tier 3. Never throws: a
     * card provider must not fail a KYC upgrade.
     */
    try {
      // The row was inserted in the promotion transaction. This only revives an older recoverable row
      // after commit.
      await cardKyc!.retryCardKycNow(va.userId, "psb_account_upgrade_approved");
    } catch (e: any) {
      console.error(`${tag} card KYC sync wake-up failed for ${va.userId}:`, e?.message);
    }

    /*
     * Tell the customer. Keyed on user + tier (`dedupeKey`) so a redelivery, reconciler pass or retry
     * sends one email. Never throws: the email queue must not fail a KYC upgrade.
     */
    try {
      const [recipient] = await db
        .select({ email: users.email, firstName: users.firstName })
        .from(users)
        .where(eq(users.id, va.userId));
      if (recipient?.email) {
        const { enqueueEmail } = await import("../email/outbox");
        const { ninVerifiedEmailHtml, kycApprovedEmailHtml } = await import("../email");
        const name = recipient.firstName || "there";
        const isTier3 = grantedTier >= 3;
        enqueueEmail({
          dedupeKey: `kyc-upgrade-approved:${va.userId}:${grantedTier}`,
          to: recipient.email,
          userId: va.userId,
          category: "kyc_upgrade_approved",
          subject: isTier3
            ? "Account Upgraded to Premium (Tier 3)"
            : "Identity Verified — Tier 2 Unlocked",
          html: isTier3 ? kycApprovedEmailHtml(name) : ninVerifiedEmailHtml(name),
        });
      }
    } catch (e: any) {
      console.error(`${tag} upgrade email enqueue failed for ${va.userId}:`, e?.message);
    }
  }
}

/**
 * Best-effort user notification by push, in-app row, email and SMS. Never blocks or fails the credit.
 *
 * A card funding can be credited by this webhook, `/api/wallet/fund-card/verify` and the browser
 * callback. `notifyUser` dedupes on `UNIQUE (dedupe_key)`, so the key must match across those paths:
 * `wallet-funded:${reference}`, where a `card_credit`'s `providerRef` is our own `tx_ref`.
 * Bank credits use a different prefix.
 */
async function notifyCredit(
  userId: string,
  amount: number,
  evt: NormalizedInboundEvent,
  updated: any,
  origin: OriginDecision | null = null,
): Promise<void> {
  const [u] = await db
    .select({ email: users.email, firstName: users.firstName, phone: users.phone })
    .from(users)
    .where(eq(users.id, userId));

  const balance = updated?.wallet?.balance ?? updated?.balance ?? "0";
  const fmtAmt = `₦${amount.toLocaleString("en-NG")}`;
  const isCard = evt.kind === "card_credit";
  // A PulsePay sender is named from their own profile, not from what the sending bank typed.
  let peerName: string | null = null;
  if (origin?.peerKind === "pulsepay" && origin.peerUserId) {
    const [peer] = await db
      .select({ firstName: users.firstName, lastName: users.lastName })
      .from(users)
      .where(eq(users.id, origin.peerUserId))
      .catch(() => [] as { firstName: string | null; lastName: string | null }[]);
    const full = [peer?.firstName, peer?.lastName].map((p) => String(p ?? "").trim()).filter(Boolean).join(" ");
    peerName = full ? `${full} on PulsePay` : "a PulsePay user";
  }
  const source = peerName || evt.senderName || evt.senderBank || "Bank Transfer";

  /*
   * Push and the in-app row go before the email guard, so a customer without an email still hears
   * about the money. Not awaited: `notifyUser` cannot throw and providers retry on slow acks.
   */
  void notifyUser({
    userId,
    title: isCard ? "Wallet Funded" : "Money Received",
    body: isCard
      ? `${fmtAmt} added to your wallet via card payment.`
      : `${fmtAmt} received from ${source}.`,
    type: "success",
    channelId: "transactions",
    data: { url: "/" },
    dedupeKey: isCard ? `wallet-funded:${evt.providerRef}` : `wallet-credit:${evt.providerRef}`,
  });

  if (!u?.email) return;

  const { sendEmail, depositReceivedEmailHtml } = await import("../email");
  const { sendSms, smsCreditAlert } = await import("../sms");

  await sendEmail({
    to: u.email,
    subject: `${fmtAmt} received in your PulsePay wallet`,
    html: depositReceivedEmailHtml({
      firstName: u.firstName || "there",
      amount,
      bankName: source,
      accountNumber: evt.accountNumber ?? evt.senderAccountNumber ?? "—",
      reference: evt.providerRef,
      newBalance: parseFloat(balance),
    }),
  }).catch(() => {});

  if (u.phone) {
    await sendSms(
      u.phone,
      smsCreditAlert(fmtAmt, source, `₦${parseFloat(balance).toLocaleString("en-NG")}`),
    ).catch(() => {});
  }
}


/**
 * Record a prepaid electricity token that 9PSB delivered asynchronously.
 *
 * 9PSB vends often settle late, and `billspayment/status` returns no token, so this webhook is the
 * only way the token reaches us. It moves no money, changes no `status` and calls no provider,
 * because callbacks are only Basic Auth protected.
 *
 * Refusals are `failed`, releasing the mutex so 9PSB retries; writing a token is idempotent.
 * Unparseable reference: we cannot tell whose token it is. No token: nothing to record.
 * Not an electricity row: the correlation is wrong.
 */
async function applyMeterToken(
  evt: NormalizedInboundEvent,
  tag: string,
  markLog: (status: "processed" | "failed" | "skipped", reason?: string) => Promise<void>,
  markQueue: (status: "done" | "failed", error?: string) => Promise<void>,
): Promise<void> {
  /*
   * Normalised as the synchronous purchase path does. `meterTokenToStore` returns null for an
   * all-zeros placeholder, which is treated as no token.
   */
  const token = meterTokenToStore(evt.meterToken) ?? "";
  const reference = evt.merchantRef ?? null;

  /*
   * Never log the token; it is worth money and logs are poorly access-controlled.
   */
  const shape = token ? `${token.length} chars` : "empty";
  /*
   * A non-reversible digest so log lines can identify the same token without printing it. The token
   * itself is stored encrypted in `webhook_queue` by `encodeQueuePayload`.
   */
  const fingerprint = meterTokenFingerprint(token);

  if (!token) {
    console.error(
      `${tag} meterToken notification for reference=${reference ?? "none"} carried NO token ` +
        `(tokenDetails ${shape}). NOT acknowledged as processed so 9PSB retries — this is the only ` +
        `route by which an asynchronous electricity token can reach us.`,
    );
    await markLog("failed", "no_token");
    await markQueue("failed", "meterToken payload carried no tokenDetails");
    return;
  }

  const txId = transactionIdFromBillReference(reference);
  if (txId === null) {
    /*
     * We cannot identify the transaction. The `webhook_queue` row for this reference holds the
     * encrypted token, and an operator can match it by meter number and time.
     */
    console.error(
      `${tag} CRITICAL: meterToken notification could not be correlated. reference=` +
        `${reference ?? "none"} did not decode to a transaction id. Meter=${evt.meterCustomerId ?? "?"} ` +
        `biller=${evt.meterBillerId ?? "?"} token=${fingerprint} (encrypted copy held in ` +
        `webhook_queue under ref ${evt.providerRef}). Match this to a transaction by hand.`,
    );
    await markLog("failed", "unparseable_reference");
    await markQueue("failed", `meterToken reference could not be decoded: ${reference ?? "none"}`);
    return;
  }

  const kind = billKindFromReference(reference);
  if (kind !== "electricity") {
    console.error(
      `${tag} CRITICAL: meterToken notification decoded to a ${kind ?? "unknown"} transaction ` +
        `(${reference}, tx ${txId}), not electricity. Refusing to write a token onto it. ` +
        `token=${fingerprint} (encrypted copy held in webhook_queue under ref ${evt.providerRef})`,
    );
    await markLog("failed", "wrong_product");
    await markQueue("failed", `meterToken reference ${reference} is not an electricity vend`);
    return;
  }

  const callbackReference = String(reference ?? "").trim().replace(/^PPY-/i, "").toUpperCase();

  /*
   * Conditional write: the row must be the exact namespaced electricity vend and hold no token yet.
   * The full reference stops an old callback attaching to a new transaction that reused the id.
   * `isNull(meterToken)` makes this idempotent; the first token wins, since the customer has already
   * been shown it, and later ones are reported.
   */
  const claimed = await db
    .update(transactions)
    .set({ meterToken: token, meterTokenAt: new Date() })
    .where(
      and(
        eq(transactions.id, txId),
        eq(transactions.type, "electricity"),
        eq(transactions.gatewayTransactionReference, callbackReference),
        isNull(transactions.meterToken),
      ),
    )
    .returning({ id: transactions.id });

  if (claimed.length) {
    console.log(
      `${tag} meterToken recorded for electricity tx ${txId} (${reference}, ${shape}) — ` +
        `no money moved, status untouched.`,
    );
    await markLog("processed");
    await markQueue("done");
    return;
  }

  /*
   * Nothing claimed: either the row already has a token (a retry, so success) or it is not an
   * electricity transaction we hold. Read it to tell them apart.
   */
  const [row] = await db
    .select({
      id: transactions.id,
      type: transactions.type,
      existing: transactions.meterToken,
      providerReference: transactions.gatewayTransactionReference,
    })
    .from(transactions)
    .where(eq(transactions.id, txId))
    .limit(1);

  if (!row) {
    console.error(
      `${tag} CRITICAL: meterToken names transaction ${txId} (${reference}) which does not exist. ` +
        `token=${fingerprint} (encrypted copy held in webhook_queue under ref ${evt.providerRef}). ` +
        "Match this by hand.",
    );
    await markLog("failed", "no_such_transaction");
    await markQueue("failed", `meterToken names a transaction that does not exist: ${txId}`);
    return;
  }

  if (String(row.providerReference ?? "").trim().toUpperCase() !== callbackReference) {
    console.error(
      `${tag} CRITICAL: meterToken reference ${reference} does not match the stored reference for ` +
        `electricity tx ${txId}. Refusing cross-era attribution; token=${fingerprint} remains ` +
        `encrypted in webhook_queue under ref ${evt.providerRef}.`,
    );
    await markLog("failed", "reference_mismatch");
    await markQueue("failed", `meterToken reference does not match transaction ${txId}`);
    return;
  }

  if (row.existing) {
    // A retry or duplicate notification. The token is already recorded, so this is success.
    const same = row.existing === token;
    if (!same) {
      /*
       * Two different tokens for one transaction. Reported, not resolved: only the disco's records can
       * say which one the meter accepts.
       */
      console.error(
        `${tag} CONFLICT: electricity tx ${txId} already holds a different token. Keeping the first ` +
          `(${meterTokenFingerprint(row.existing)}) and NOT overwriting it with the new one ` +
          `(${fingerprint}, ${shape}). Confirm with 9PSB which token the meter accepts; the new ` +
          `value is held encrypted in webhook_queue under ref ${evt.providerRef}.`,
      );
    } else {
      console.log(`${tag} meterToken for tx ${txId} already recorded — duplicate notification, no change.`);
    }
    await markLog("processed");
    await markQueue("done");
    return;
  }

  console.error(
    `${tag} CRITICAL: meterToken decoded to tx ${txId} but its type is "${row.type}", not electricity. ` +
      `token=${fingerprint} (encrypted copy held in webhook_queue under ref ${evt.providerRef}). ` +
      "Match this by hand.",
  );
  await markLog("failed", "wrong_product");
  await markQueue("failed", `meterToken tx ${txId} is type ${row.type}`);
}
