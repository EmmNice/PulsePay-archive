/**
 * The ONE inbound-webhook money pipeline, shared by every provider.
 * ─────────────────────────────────────────────────────────────────────────────
 * Provider-specific logic lives in the InboundWebhookProvider implementations.
 * Everything dangerous lives here, exactly once:
 *
 *   1. Receipt log      — so "never arrived" is distinguishable from "rejected"
 *   2. Authenticate     — fails CLOSED
 *   3. Idempotency      — UNIQUE(provider, event_ref) as a DB-level mutex
 *   4. Fast ack         — providers retry aggressively (9PSB: 5x) on slow/failed acks
 *   5. Re-confirm       — server-to-server; a signature proves the caller, NOT the money
 *   6. Exact amount     — compared in integer kobo, never float equality
 *   7. Credit once      — under the wallet row lock, with the KYC cap enforced
 *
 * Money-safety invariants:
 *   • A wallet is credited ONLY after confirm() returns confirmed=true.
 *   • When confirm() throws (provider unreachable) we do NOT credit and mark the
 *     event failed for reconciliation — an indeterminate result never pays out.
 *   • The provider-stated amount wins over the webhook-stated amount.
 *   • Every credit is keyed on the provider's stable reference, so retries and
 *     the redirect-callback path can never double-credit.
 */

import { createHash } from "node:crypto";

import type { Request, Response } from "express";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "../db";
import { creditNoteTag, isDuplicateCreditMarker, isUniqueViolation } from "../idempotency";
import { users, wallets, transactions, virtualAccounts, webhookLogs, webhookQueue, bankTransfers, securityEvents } from "@workspace/db";
import { storage } from "../storage";
// `flutterwave.toKobo` is a thin wrapper over `money.toKobo` that rethrows as a
// FlutterwaveError, so mixing them is safe — same conversion, same rounding.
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
// Statically imported, unlike email/sms below: `notifyUser` pulls in only the two Drizzle tables it
// writes, so there is no heavy transport client to defer, and it is on the hot path of every credit.
import { notifyUser } from "../notifications/notifyUser";
import { meterTokenToStore } from "../electricityToken";

/**
 * The tier a successful 9PSB §6a `wallet_upgrade` grants when the provider does not
 * say which one.
 *
 * 9PSB's wallet upgrade is the NIN-backed upgrade, which is Tier 2 in PulsePay's
 * scheme, and Tier 2 is what every upgrade PulsePay submits today asks for. This is
 * now only the FALLBACK: the approval message states the tier ("Account upgraded to
 * tierX") and `parsePsbUpgradedTier` reads it, because the same endpoint also serves
 * Tier 3.
 */
const PSB_UPGRADE_GRANTS_TIER = 2;
import type { InboundConfirmation, InboundWebhookProvider, NormalizedInboundEvent } from "./InboundWebhookProvider";

// KYC receiving caps used to be a local KYC_BALANCE_CAPS table here. It now
// comes from ../limits so it cannot drift from what the rest of the system
// enforces (this copy still had Tier 3 as MAX_SAFE_INTEGER, i.e. uncapped).

/**
 * Exact amount comparison in integer minor units. Never float equality.
 *
 * One-sided-missing counts as a mismatch. It used to return `false` — "no
 * difference" — which meant the one case worth shouting about, a provider that
 * confirmed a transfer without telling us its value, produced silence. Both sides
 * absent is genuinely nothing to compare.
 */
function amountsDiffer(a: string | undefined, b: string | undefined): boolean {
  if (!a && !b) return false;
  if (!a || !b) return true;
  try {
    return toKobo(a) !== toKobo(b);
  } catch {
    return true; // unparseable ⇒ treat as a mismatch and log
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

  // ── 1. Receipt log (before auth, so rejected deliveries are still visible) ──
  /*
   * ── THE RECEIPT MISSED 9PSB'S SECOND PAYLOAD SHAPE ───────────────────────────
   *
   * This read `nipsessionid ?? data.tx_ref ?? orderref` only. 9PSB documents TWO transfer shapes and
   * `PsbInboundWebhook.parse()` handles both: a SHORT flat body keyed `nipsessionid`, and a LONG
   * nested body whose reference is `transaction.externalreference`. The LONG shape has no
   * `nipsessionid`, so `earlyRef` resolved to "none", the `if (earlyRef !== "none")` guard skipped the
   * insert, and **no receipt row was written at all**.
   *
   * That defeats the one thing this step exists for. The receipt is written BEFORE authentication
   * precisely so a delivery rejected at the door still leaves a durable trace — so for LONG-format
   * credits, a forged or misconfigured delivery was invisible, which is the exact case an operator
   * would be trying to investigate.
   *
   * `transaction.externalreference` is added, and `data.reference` alongside it for the Flutterwave
   * shape this same handler serves. The keys are kept deliberately shallow and literal rather than
   * delegated to `provider.parse()`: parsing happens after authentication, and moving it earlier
   * would mean running provider code on an unauthenticated body.
   */
  /*
   * ── AND THE SAME BUG AGAIN, FOR ACCOUNT UPGRADES ────────────────────────────────
   *
   * The list above is every reference an INFLOW might carry. An account-upgrade body is
   * `{accountNumber, status, message}` (9PSB §9b, quoted verbatim in
   * docs/9psb-tier2-lifecycle.md) and carries NONE of them — so `earlyRef` resolved to
   * "none", the `if (earlyRef !== "none")` guard skipped the insert, and no receipt row
   * was ever written for an upgrade notification. `markReceipt` was a no-op for the whole
   * request.
   *
   * The consequence is not a missing log line, it is a wrong conclusion. An upgrade
   * delivery rejected at the door — bad Basic credential, or a shape we could not
   * classify — left NOTHING in `webhook_logs`. And on the strength of that table we told
   * 9PSB twice, in writing, "we have never received an account_upgrade webhook, not once,
   * for any account". That claim was drawn from a table that COULD NOT RECORD ONE THAT
   * FAILED. It may well be true; it was never evidence.
   *
   * So the fallback is now a digest of the body rather than the string "none", and a
   * receipt is written for every delivery whatever shape it takes. The upgrade keys are
   * also named explicitly, ahead of the digest, so the row is readable by a human
   * looking for one account.
   *
   * `receipt_` prefix retained — `admin/transactionTrace.ts` strips it when correlating a
   * reference, and changing the shape here would silently break that lookup.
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
     * §9b account upgrade. Same key the idempotency mutex will later use, so the receipt
     * and the mutex row for one notification are trivially greppable together.
     */
    (ctx.body?.accountNumber && ctx.body?.status
      ? `upgrade:${ctx.body.accountNumber}:${ctx.body.status}`
      : undefined);

  const earlyRef = String(
    naturalRef ??
      /*
       * Nothing recognisable. A content digest still gives a stable, dedupable key, so a
       * shape we have never seen is recorded once rather than not at all — which is
       * precisely the case where an operator most needs to see the delivery.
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
   * Unconditional. `earlyRef` can no longer be "none" — it falls back to a body digest —
   * so the guard that used to stand here only had one effect left: skipping the insert for
   * exactly the payload shapes we had not enumerated, which is the opposite of what a
   * receipt is for.
   */
  /*
   * Upsert, so a REDELIVERY updates the receipt instead of vanishing.
   *
   * The receipt ref is deterministic for an upgrade (`upgrade:<account>:<status>`), so a second
   * delivery of the same logical event collided on `UNIQUE(provider, event_ref)`. The duplicate was
   * swallowed, `receiptLogId` stayed null, and `markReceipt` then became a no-op FOR THE WHOLE
   * REQUEST — which had two bad consequences:
   *
   *   · a receipt froze at whatever the FIRST delivery reached, so a `rejected_bad_auth` row outlived
   *     the broken credential by two weeks and read as though the retry had failed too;
   *   · and a successful retry recorded nothing at all, so the recovery was invisible.
   *
   * Taking the existing id back on conflict makes the receipt say what happened MOST RECENTLY, which
   * is what anyone reading it wants. The mutex row, a different key space entirely, still carries
   * exactly-once — this row has never been a lock and cannot become one.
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
    // ── 2. Authenticate — fails closed ──────────────────────────────────────
    if (!provider.authenticate(ctx)) {
      console.warn(`${tag} Rejected — authentication failed`);
      await markReceipt("rejected_bad_auth");
      /*
       * The REASON goes in the audit trail, not just to stdout.
       *
       * Seventeen 9PSB deliveries were rejected across five weeks, and because this event recorded
       * only "authentication failed", a wrong password, a wrong username and a wrong auth scheme were
       * indistinguishable afterwards. Logs had rotated; the database had kept the fact and lost the
       * cause. `describeAuthFailure` is secret-free by contract — reasons, match booleans and lengths.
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
     * A payload we cannot classify THAT CARRIES AN AMOUNT.
     *
     * Checked before `ignored`, and answered with a retryable failure rather than
     * an ack, because the two failure directions here are not remotely
     * equivalent. Acking tells the provider "delivered and understood": they stop
     * retrying, no wallet is credited, nothing is flagged, and the first sign of
     * trouble is a customer asking where their deposit went — with no artifact
     * left to reconstruct it from. Refusing keeps the notification alive in the
     * provider's retry queue while a human works out the shape.
     *
     * Deliberately NOT quarantined. `quarantineInboundCredit` records a
     * PROVIDER-CONFIRMED amount, and by definition we could not confirm this one
     * — we do not know how to requery a shape we cannot classify. Writing the
     * claimed figure into that column would hand an operator an unverified number
     * in a field whose whole contract is that it has been verified, which is how
     * a made-up amount gets credited by hand.
     *
     * The webhook receipt row plus a critical alert are the durable artifact.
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
     * ── A CLASSIFIED MONEY EVENT WITH NO USABLE REFERENCE ───────────────────────────────
     *
     * This guard is new, and the hole it closes is the same silent-loss shape as the
     * `unrecognised` check above — but reached from the opposite direction, which is why it was
     * missed. `unrecognised` catches a payload we could not CLASSIFY. This catches one we
     * classified perfectly well, as a credit, that carries no reference we can key on.
     *
     * Several provider parsers fell back to the empty string for `providerRef`:
     * `PsbInboundWebhook` for both LONG and SHORT bank credits, and
     * `FlutterwaveInboundWebhook` for card credits. An empty string is falsy, so a REAL
     * INFLOW landed in the branch below — acked `200` with the provider's success envelope,
     * marked `ignored`, no wallet credited, no quarantine row, no alert. The provider records
     * it delivered and never retries. A customer's deposit is gone with nothing to reconstruct
     * it from, and the only trace is a receipt row saying `ignored`.
     *
     * The providers now derive a content digest instead of an empty string, so this should be
     * unreachable for them. It stays because it is the CENTRAL invariant — money is never acked
     * without a durable key — and it holds for a provider added later whose author does not
     * know about this.
     *
     * Answered `503` rather than `200`, for the reason the `unrecognised` branch gives: refusing
     * keeps the notification alive in the provider's retry queue while a human looks at it.
     * Deliberately NOT quarantined: `quarantineInboundCredit` records a PROVIDER-CONFIRMED
     * amount, and this figure is unconfirmed by definition.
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

    // ── 3. Idempotency mutex ────────────────────────────────────────────────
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
       * ONLY a unique violation means "the ref is taken". Anything else means the mutex
       * itself is broken, and the two must not be conflated.
       *
       * This `catch` had no condition at all. Every failure — the database being
       * unreachable, a connection killed mid-statement, a column missing after a bad
       * deploy — was read as "already processed", and then one of two things happened:
       * `reclaimAbandonedMutex` also failed or found nothing, so the event was acked as
       * a duplicate and the deposit was silently dropped; or it "reclaimed" and
       * processing continued with NO mutex held, which is the one condition under which
       * two concurrent deliveries of the same credit can both reach the credit step.
       *
       * So a non-duplicate failure now stops the request and answers 500. The provider
       * retries — 9PSB up to 5 times — which is exactly the behaviour wanted while our
       * database is unwell: nothing is credited, nothing is acked, and the event comes
       * back when we are healthy again.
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

      // The ref is taken. That is USUALLY a genuine redelivery of an event we
      // already handled — 9PSB §9a says to answer success in that case — but it
      // is also what an abandoned attempt looks like.
      //
      // The mutex row is written `pending` BEFORE the async credit runs. If the
      // process died, was redeployed, or the credit threw between those two
      // points, the row survives as `pending` forever. The provider's retry then
      // conflicts here, receives 200, and stops retrying: the customer's deposit
      // is never credited and the only trace is a log line. Reclaiming a stale
      // `pending` row is what makes provider retries a working recovery path.
      const reclaimed = await reclaimAbandonedMutex(provider.name, evt.providerRef, tag);
      if (!reclaimed) {
        console.log(`${tag} Duplicate event — already processed ref: ${evt.providerRef}`);
        /*
         * Record the redelivery. `webhook_replay_attempt` existed in the event
         * vocabulary and was never once raised, so the platform had no record of how
         * often providers re-send events it has already settled — which is the only data
         * that distinguishes a provider retrying normally from someone replaying a
         * captured webhook against us.
         *
         * Severity is forced DOWN to "low" from the type's "high" default. A redelivery
         * here is overwhelmingly a provider doing what its documentation says it will do,
         * and at "high" this would email the administrator on every retry — which would
         * teach whoever reads those emails to filter them, including the ones that
         * matter. Low still persists the row, which is the point: it becomes countable.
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
     * ── THE REPLAY RECORD, AND WHY ITS FAILURE IS FATAL ────────────────────
     *
     * Written BEFORE the ack, and a failure to write it now refuses the delivery
     * instead of continuing.
     *
     * This used to be wrapped in a bare catch marked "non-fatal". It was not
     * non-fatal. The row is the only artifact that survives the process dying between
     * the ack below and the end of `processInboundEvent`, and in that window the
     * provider has already been told "delivered and understood" — so 9PSB will not
     * redeliver, and `reclaimAbandonedMutex` never sees the second attempt it needs in
     * order to recover. With the insert silently skipped, a settlement could leave the
     * sender's account and leave no trace on our side at all.
     *
     * Answering 500 here is the safe direction: nothing has been credited, the mutex
     * ref is released, and 9PSB retries (10 attempts, WaaS v3.1 §9). A delivery
     * refused while our database is unwell costs us a retry. A delivery accepted
     * without a durable record can cost a customer their deposit.
     *
     * `encodeQueuePayload` can also throw by design — it encrypts the sensitive
     * section and `KYC_ENCRYPTION_KEY` is mandatory in production. That lands here
     * too, which is correct: a meter token we cannot encrypt must not be stored, and
     * must not be dropped either. The provider keeps it alive in their retry queue.
     */
    let queueItemId: number | null = null;
    try {
      const [q] = await db
        .insert(webhookQueue)
        .values({
          provider: provider.name,
          // Replay-sufficient, with the sensitive fields encrypted at rest. See
          // webhookQueuePayload.ts for exactly what is and is not kept in the clear.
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
     * `processed` and `skipped` are terminal: the event is done with, and the ref
     * must stay locked so a redelivery cannot re-credit.
     *
     * `failed` is NOT terminal, and this is the important asymmetry. Nothing was
     * credited, so the event still needs to happen — but leaving the ref locked
     * meant the provider's retry was answered "duplicate, success" and the money
     * was silently dropped. Every failure path in this handler had that effect:
     * confirmation error, missing wallet, unattributable account, unparseable
     * amount, CAP_EXCEEDED, or any thrown exception.
     *
     * On failure the ref is therefore renamed out of the way — preserving the
     * audit row and its reason — which frees the original ref for the provider's
     * next attempt. Re-crediting is not a risk: the credit is the last step and is
     * independently guarded by the creditNoteTag() check and by creditWallet's
     * own conditional update.
     */
    const markLog = async (status: "processed" | "failed" | "skipped", reason?: string) => {
      if (!webhookLogId) return;
      if (status === "failed") {
        await db
          .update(webhookLogs)
          .set({
            status: "failed",
            // Suffixed so (provider, event_ref) is free again while the row and
            // its reason survive for reconciliation.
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

    // ── 4. Ack immediately, in the provider's required shape ────────────────
    //
    // Everything durable has already happened by this point: the receipt row, the
    // idempotency mutex, and the replay record. That ordering is the whole safety
    // property — see the queue insert above. Acking here is now a statement we can
    // stand behind ("we have this, and we can finish it without you") rather than a
    // promise made before anything was written down.
    res.status(200).json(provider.ack(evt));

    // ── 5+ Async: confirm, then credit ──────────────────────────────
    //
    // Still fire-and-forget, because the provider must not wait on a wallet lock. The
    // difference is that dying in here is now recoverable: the queue row stays
    // `processing`, `replayInboundWebhookQueue` finds it once it is older than the
    // orphan window, and re-drives this same function against a fresh provider
    // confirmation.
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
 * The post-ack money pipeline, as a function both the live delivery and the
 * replayer call.
 * ───────────────────────────────────────────────────────────────────────────────
 * WHY THIS IS NOT INLINE ANY MORE
 *
 * This was the body of a `setImmediate` closure inside `handleInboundWebhook`, which
 * meant it could only ever run for a request that was in flight. A crash between the
 * 200 ack and the end of this work therefore had no second attempt: the provider had
 * been told "understood" and would not redeliver, and there was no other caller that
 * could pick the event up.
 *
 * Lifting it out changes nothing about the order of operations — confirm, then price
 * from the PROVIDER'S figure, then attribute, then credit once under the wallet lock
 * — and adds one caller: `replayInboundWebhookQueue`.
 *
 * ── THE INVARIANT THAT MAKES REPLAY SAFE ─────────────────────────────
 *
 * Replay is safe ONLY because this function re-establishes every financial fact from
 * the provider on every single run. `provider.confirm(evt)` is called here, not by
 * the caller, so there is no code path — live or replayed — that can credit from a
 * stored amount. A replayed event whose confirmation now fails is not credited,
 * exactly as a live one would not be.
 *
 * The second guard is idempotency, which was already here and is unchanged: the
 * `creditNoteTag` lookup, the unique credit marker that `isDuplicateCreditMarker`
 * catches, and `creditWallet`'s own conditional update. Those are what make running
 * this twice for one reference a no-op rather than a double credit, and they are the
 * reason a replayer can be pointed at a row without knowing whether the original
 * attempt got as far as the credit.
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
     * ── VAS METER TOKEN — NO MONEY MOVES HERE ────────────────────────────
     *
     * FIRST in this block, and it returns, so a token notification can never reach `confirm()` or
     * any credit path below. That ordering is the safety property: this is a notification about a
     * vend WE initiated and have ALREADY debited, not an inbound payment, and the crediting
     * pipeline below exists to turn provider notifications into money.
     *
     * It also does not touch `status`. The reconciler owns whether that vend succeeded, and it
     * decides on an authenticated server-to-server requery — not on an inbound callback. A token
     * arriving is strong evidence the vend landed, but "strong evidence" is precisely what this
     * codebase has learned not to settle money on: 9PSB's callbacks carry no signature, only a
     * shared Basic Auth credential, so a leaked credential must not be able to mark vends complete.
     *
     * What it does is the one thing only it can do: record the token. `billspayment/status` returns
     * no token at all, so for an electricity vend that did not answer synchronously this webhook is
     * the ONLY route by which the customer's token can reach us.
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
       * The webhook body announced a final outcome, but 9PSB's own status API
       * still reports the review as open.
       *
       * The status API stays authoritative — a signature proves the caller, not
       * the content, and trusting the body here would undo the control that
       * stopped Tier 2 being granted on an unreviewed upgrade. But taking the
       * conservative value and marking the delivery "processed" would strand the
       * customer: 9PSB send one notification per outcome, nothing polls
       * `upgrade_status` on a schedule, and the customer's own screen reads
       * "still reviewing" — so an approval lost to a read-after-write lag would
       * never be noticed by anyone.
       *
       * So no tier is granted, and the disagreement is made loud instead: an
       * alerting security event, and a FAILED queue row so it lands in the admin
       * dead-letter view rather than looking successfully handled.
       *
       * Marking the log FAILED also releases the idempotency key — `markLog`
       * suffixes `event_ref` with `released:<ts>:` precisely so a retry is not
       * deduped against a delivery that did not complete. 9PSB retry aggressively,
       * so if this really was a lag, their next attempt finds the status API caught
       * up and promotes the customer on its own. That is the recovery path, and it
       * only exists because this is recorded as failed rather than processed.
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

      // Prefer the status the provider's status API reported over the
      // unverified webhook body.
      await applyAccountUpgrade({ ...evt, upgradeStatus: apiStatus }, tag);
      await markLog("processed");
      await markQueue("done");
      return;
    }

    /*
     * ── Reversal of an outbound payout — PROVIDER-CONFIRMED, then applied ────────
     *
     * The confirmation is new and it is the point of this branch. Previously this called
     * `applyPayoutReversal` directly and never invoked `provider.confirm()` at all — the
     * provider's own reversal branch was unreachable dead code. So the only thing between
     * an inbound HTTP request and a customer being credited was the shared Basic Auth
     * credential, on a callback carrying no signature, no timestamp and no nonce.
     *
     * `confirm()` now runs a §8 TSQ and reports `confirmed` only when 9PSB's own records
     * say the payout FAILED. The three outcomes are handled distinctly because collapsing
     * them loses money in one direction or the other:
     *
     *   throws        → indeterminate. Released and left replayable.
     *   not confirmed → contradicted or unverifiable. Refused LOUDLY, never applied.
     *   confirmed     → apply the reversal.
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
         * The provider does not support this reversal. Either their TSQ says the payout
         * SUCCEEDED — which makes this notification a contradiction, and possibly a
         * replayed or forged one — or the payload named no reference we could verify
         * against.
         *
         * Critical, because the benign readings (9PSB inconsistency, a misrouted test
         * callback) and the malignant one (somebody holding the Basic Auth credential
         * trying to pull money out) are indistinguishable from here, and only the second
         * is urgent. Recorded FAILED so it lands in the dead-letter view rather than
         * looking handled.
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
         * Provider-confirmed that a payout failed, and we cannot say which of ours it was.
         * Money is genuinely coming back and nothing on this platform accounts for it,
         * which is the same class of problem as an unattributable inflow and deserves the
         * same treatment: a durable, queryable exception rather than a log line.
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

    // ── 5. Mandatory server-to-server confirmation ──────────────────────
    let confirmation;
    try {
      confirmation = await provider.confirm(evt);
    } catch (err: any) {
      // INDETERMINATE — never credit on an unconfirmed event.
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
     * ── 6. Zero-trust amount: only the PROVIDER's number may be credited ──
     *
     * This was `confirmation.amount ?? evt.amount`, and the `??` was the whole
     * problem. The file header promises "the provider-stated amount wins over
     * the webhook-stated amount", but the fallback meant the webhook's amount
     * won whenever the provider's confirmation did not carry one — which is
     * precisely the case where we know least.
     *
     * That mattered because 9PSB's `confirm()` derived `confirmed` from the
     * response ENVELOPE alone and pulled the amount out of three optional keys.
     * A success envelope with an empty `data`, or with the amount under a key
     * we do not read, produced `confirmed: true` and `amount: undefined` — and
     * then this line credited a number that came from the request body. 9PSB's
     * webhook auth is Basic Auth with a credential we choose, so anyone holding
     * it could have named the amount.
     *
     * `amountsDiffer` also hid it: it returned false when either side was
     * missing, so no mismatch warning fired on exactly this path.
     *
     * There is no fallback now. An inflow we cannot independently price is
     * recorded as failed and left for reconciliation, which is recoverable.
     * Crediting an attacker-chosen amount is not.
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

    // ── Resolve the owning user ────────────────────────────────────────
    const attribution = await resolveBeneficiary(evt, tag, confirmation);
    if (attribution.reason) {
      /*
       * Real money that belongs to somebody, and we cannot say who.
       *
       * This used to end here: mark the log `failed` with the reason
       * "unattributable", mark the queue failed, return. The amount was confirmed by
       * the provider, so it had genuinely left the sender's account — and from the
       * platform's point of view it then ceased to exist. Nothing listed it, nobody
       * was told, and the only trace was a log line plus a `released:<ts>:<ref>` row
       * whose purpose is to be ignored. A customer asking "where is my deposit?"
       * could not be answered.
       *
       * It now goes to the suspense account: a queryable row with the confirmed
       * amount, the destination number, the sender's details and the specific reason
       * it could not be attributed. Still not credited — that decision stays with a
       * human — but no longer lost.
       */
      const held = await storage
        .quarantineInboundCredit({
          provider: provider.name,
          providerRef: evt.providerRef,
          eventKind: evt.kind,
          // The provider-confirmed figure, which is the only one with authority.
          amount,
          accountNumber: evt.accountNumber ?? null,
          reason: attribution.reason,
          senderName: evt.senderName ?? null,
          senderAccountNumber: evt.senderAccountNumber ?? null,
          senderBank: evt.senderBank ?? null,
        })
        .catch((qErr: any) => {
          /*
           * Quarantining failed. Do NOT let that be silent and do NOT credit
           * anything: log at the highest volume available and still release the ref
           * so the provider's retry gets another chance to record it.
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
       * Alert on the first quarantine only.
       *
       * `markLog("failed")` releases the mutex ref on purpose, so the provider keeps
       * retrying and this same credit arrives repeatedly for as long as it stays
       * stuck. Paging on every redelivery would bury the alert that matters under
       * copies of itself, so `firstTime` — which comes from the quarantine row's own
       * attempt counter, not from anything in memory — gates it.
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

    // Second idempotency layer, genuinely shared with the card
    // redirect-callback path now that both derive the marker from
    // creditNoteTag(). This previously built the tag inline as
    // `<provider>_ref:<ref>` while the redirect path wrote `card_ref:<ref>`,
    // so the two never matched and a card funding confirmed by the browser
    // was credited a second time when the webhook arrived.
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
       * A known customer with no wallet row, holding provider-confirmed money.
       *
       * This used to be a `console.warn` and a release. The release is right — the ref
       * must be freed so a retry can settle it once the wallet exists — but on its own it
       * meant a confirmed deposit for an identified customer left no record anywhere. The
       * only trace was one warning line and a `released:<ts>:<ref>` row whose whole
       * purpose is to be ignored, so "where is my deposit?" had no answer.
       *
       * Held in the same suspense register as every other confirmed-but-unbankable
       * credit. Releasing it afterwards is a one-line admin action that already exists,
       * because `resolveQuarantinedCredit` already carries `creditedUserId`.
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
     * Who sent it, decided before pricing. A credit the server can prove came from another PulsePay
     * customer is a PulsePay-to-PulsePay transfer: it is priced by the PulsePay rule (charged, if at
     * all, to the sender — pricing.ts), never by the from-other-banks inbound fee below. Best-effort:
     * if it cannot be assessed, the credit is treated as an ordinary bank credit.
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
    // Integer kobo. `(amount - fee).toFixed(2)` in floats can land a kobo away
    // from the figure the fee was recorded as, so the credit and the revenue row
    // would not reconcile against the gross.
    const netCredit = koboToNumber(subKobo(toKobo(amount), toKobo(inboundFee)));

    /*
     * ── 6b. Post No Debit: hold the credit instead of banking it ────────
     *
     * PND means "may receive but may not pay out", so crediting a restricted wallet
     * would be defensible — the money would simply be frozen there by the outbound
     * block. The brief asks for it to be held instead, and that is the right call for
     * a reason worth writing down: once money is in the spendable balance it is
     * commingled. A subsequent lawful payout, a card auto-debit, or a maintenance fee
     * would draw against funds that may have to be returned to the sender, and
     * unpicking which naira belonged to whom after the fact is exactly the problem
     * an escrow register exists to prevent.
     *
     * Reuses `inbound_credit_quarantine`, the existing suspense register, rather than
     * inventing a second one. Its UNIQUE (provider, provider_ref) already makes a
     * redelivery idempotent, and its resolve path already carries `creditedUserId` —
     * so releasing held money to the customer once PND is lifted is an action that
     * already exists rather than one this change has to invent.
     *
     * Placed AFTER attribution and the duplicate-credit check, so a held row always
     * names a known customer, and BEFORE the fee and the cap — neither of which should
     * be assessed against money we are not banking.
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
          // The provider-confirmed GROSS amount. No inbound fee is taken on money we
          // are not crediting — charging a fee to hold someone's own funds would be
          // indefensible, and it would also have to be reversed on release.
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
         * The escrow row did not persist, so there is no durable record of this money.
         *
         * Released rather than marked skipped, deliberately. `markLog("skipped")` keeps
         * the ref locked and a provider redelivery is then answered "duplicate,
         * success" — which is only safe when we HAVE recorded the money somewhere.
         * With no quarantine row that would drop a real deposit silently, so the ref
         * is freed and the provider's retry gets another chance to record it.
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
       * Terminal: `skipped`, not `failed`.
       *
       * The money is durably recorded in the escrow register, so there is nothing to
       * retry and the ref stays locked — a redelivery is correctly answered as a
       * duplicate. This is the opposite choice from the unattributable-credit branch
       * above, which releases the ref precisely because it wants the provider to try
       * again.
       */
      console.warn(
        `${tag} ⏸ PND HOLD ref=${evt.providerRef} user=${userId} amount=₦${amount} ` +
          `→ escrow #${held.id}, NOT credited.`,
      );
      await markLog("skipped", "pnd_held");
      await markQueue("done", `held in escrow #${held.id} — account under PND`);
      return;
    }

    // ── 7. Credit once, under lock, with the balance cap enforced ──────
    /*
     * Grant-aware, via the shared helper. This is the main inbound-transfer credit path, and it
     * used `balanceCapFor(kycTier)` — the tier cap alone, which ignores an approved Ultimate
     * customer's `premium_vip_balance_uncapped`. So a customer told (in the app and by email)
     * that they have no maximum balance would still have an inbound credit rejected at
     * `TIER_LIMITS[3].balanceCap`. `balanceCapForWallet` selects the grant columns itself, so
     * this now resolves the same cap the debit path and the internal-transfer recipient leg do.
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
         * Real money, a known owner, and a cap that says it cannot go into their balance.
         *
         * Previously released with nothing recorded. The customer's own bank has debited
         * the sender, 9PSB confirmed the settlement, and from the platform's point of view
         * the money then ceased to exist — while the customer sees no credit and no
         * explanation. Both legitimate resolutions (upgrade their tier, or return it to
         * the sender) require somebody to know the money is sitting there.
         *
         * Held on the GROSS confirmed amount rather than `netCredit`: no inbound fee is
         * taken on money we are not banking, and charging one would have to be reversed
         * on release.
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
       * The credit-marker unique index refused the insert, which means this deposit
       * was ALREADY credited — by the card redirect-callback path, or by a
       * concurrent delivery of this same event that got there first.
       *
       * That is success, and treating it as one is not a nicety. The `already` SELECT
       * above is a read, so it cannot exclude a concurrent writer; the index is what
       * actually decides. Before this branch, losing that race threw, fell to the
       * outer handler, and was recorded as `markLog("failed", "exception")` — which
       * RELEASES the mutex ref. The provider then retried, raced again, failed again,
       * and released again: an unbounded retry loop against a deposit that had been
       * correctly credited all along, with each pass writing a fresh alarming log
       * line about money that was never at risk.
       *
       * Marked `processed` so the ref stays locked and the loop ends.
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
     * ── 8. The fee row, which must not be able to unwind the credit ─────────────
     *
     * The wallet is already credited and committed at this point, so this is the one step
     * in the pipeline whose failure must NOT be treated as a failure of the delivery.
     *
     * It used to be unguarded. A throw here — a dropped connection, a constraint — fell to
     * the outer catch, which records `markLog("failed", "exception")`, and `markLog` on
     * failure RELEASES the idempotency ref. The provider then retried, the retry found the
     * credit marker already present, and marked the event `processed`. Net effect: the
     * customer was correctly credited the NET amount, the platform never recorded the fee
     * it had already deducted, and nothing anywhere said so. A silent revenue leak that
     * grows with volume and is invisible in every report.
     *
     * So the failure is caught, the delivery still settles as `processed` (which is the
     * truth — the money landed correctly), and the missing row becomes a critical alert
     * carrying the exact figures needed to post it by hand.
     *
     * Deliberately NOT quarantined: `inbound_credit_quarantine` holds money that has not
     * reached a customer, and this money has. Putting it there would invite an operator to
     * credit an already-credited deposit.
     */
    if (inboundFee > 0) {
      /*
       * Journal the fee, so the double-entry books see the GROSS that arrived.
       *
       * The `transactions` row carries the NET credit, which is correct — it is what the customer
       * received. But it means the trigger posts only `DR cash:in_transit:psb (net) / CR
       * liability:wallet:N (net)`, and the fee was invisible to the journal entirely: `income:fees`
       * had never received a naira of inbound revenue, and the cash account was understated by
       * every fee ever charged. `platform_revenue` recorded it, but that table is not the journal.
       *
       * This pair completes the picture — `DR cash:in_transit:psb (fee) / CR income:fees (fee)` —
       * so the two postings together say what actually happened: gross arrived, net is owed to the
       * customer, the difference is ours.
       *
       * Keyed on the provider reference, which is already the idempotency key for the credit
       * itself, so a webhook redelivery cannot book the fee twice. Posted before the revenue row
       * on purpose: both are non-fatal and independent, and the failure branch below explains why
       * neither can be allowed to affect the customer's credit.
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
     * ── 9. Who it came from ────────────────────────────────────────────────────
     *
     * After the credit and its fee have committed, and outside both: it changes no money, so its
     * failure must not reach the delivery's outcome. See transactions/inboundOrigin.ts for when a
     * sender counts as another PulsePay customer.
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
 * Returns the row id to reuse when the previous attempt clearly died before
 * settling, or null when the event was genuinely already handled.
 *
 * The distinction is the row's status. `processed` and `skipped` are settled
 * outcomes and must stay locked. A row still `pending` well past any plausible
 * processing time means the attempt that claimed it never finished — the process
 * was redeployed, the container was killed, or an await never resolved — and
 * without reclaiming it the ref stays locked forever and the deposit is lost.
 *
 * The grace period must comfortably exceed normal processing (a server-to-server
 * confirmation plus a credit, ~seconds) while staying inside the provider's retry
 * schedule, so a retry arrives after the window rather than during live work.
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
 * Map an event to the owning user.
 *   bank_credit — via the destination NUBAN on virtual_accounts
 *   card_credit — via the userId WE embedded in the charge metadata
 */
/** Why a credit could not be attributed. Recorded on the quarantine row. */
type AttributionFailure = "no_active_account" | "ambiguous_account" | "no_beneficiary";

async function resolveBeneficiary(
  evt: NormalizedInboundEvent,
  tag: string,
  confirmation?: InboundConfirmation,
  /*
   * `reason` is the discriminant, not `userId`.
   *
   * Narrowing on `!userId` would not work: `string` includes `""`, so TypeScript cannot
   * rule out the success branch from a falsy check and every `attribution.reason` read
   * would be an error. Discriminating on the reason — a union of string literals plus
   * null — narrows exactly, which means the compiler now guarantees a caller cannot read
   * a user id off a refusal.
   */
): Promise<{ userId: string; reason: null } | { userId: null; reason: AttributionFailure }> {
  if (evt.kind === "card_credit") {
    /*
     * The beneficiary must come from the provider's verified response.
     *
     * This read `(evt.raw as any).data.meta.userId` — straight out of the webhook
     * body. Flutterwave authenticates with a STATIC `verif-hash` header that is
     * not bound to the body and never expires, so anyone holding that one value
     * could name a real successful transaction and an arbitrary `meta.userId`, and
     * the confirmed amount landed on that user's wallet. The amount was
     * zero-trusted; the recipient was not.
     *
     * `confirmation.beneficiaryUserId` is read from the metadata Flutterwave
     * returns for the transaction it verified, so the provider is the one saying
     * whose charge this was. No fallback to the body: an unattributable event is
     * released for reconciliation, which is the safe outcome.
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
   * Attribution by account number, and it must be UNAMBIGUOUS.
   *
   * This read `const [va] = ...` — the first row of however many matched — and its
   * answer decides whose wallet real money is credited to. `account_number` has no
   * unique constraint (only `account_reference` does), and the previous provider
   * issued shared *collection* accounts that were left behind when it was removed,
   * so several active rows can carry one number.
   *
   * `.limit(2)` is enough to detect that: one row means a safe answer, two means stop.
   * Returning null sends the credit to manual reconciliation, which is the only
   * acceptable outcome — crediting an arbitrary customer with someone else's deposit
   * would then have to be clawed back from somebody who did nothing wrong.
   */
  /*
   * `describeAccountOwner` rather than `resolveAccountOwner` because the quarantine row
   * has to say WHICH refusal this was. "No active 9PSB account holds this number" and
   * "several do" look identical in a null, and they send an operator to different work:
   * the first is a payment to a number we do not recognise, the second is a duplicate
   * somebody has to adjudicate. The strictness is unchanged — same query, same refusal.
   */
  const owner = await storage.describeAccountOwner(evt.accountNumber);
  if (owner.userId) return { userId: owner.userId, reason: null };

  /*
   * REMOVED: a fallback that matched the inbound account number against
   * `users.wallet_account_reference`:
   *
   *     const [u] = await db.select({ id: users.id }).from(users)
   *       .where(eq(users.walletAccountReference, evt.accountNumber));
   *     if (u?.id) return u.id;
   *
   * This was the most dangerous legacy path left in the codebase, and it undid the
   * guard immediately above it.
   *
   * `wallet_account_reference` is the retired provider's column renamed — it was
   * `monnify_account_reference` until 2026-08-12 (see migrate_provider_rename.ts). It
   * holds a PROVIDER REFERENCE, not a NUBAN. The two are different kinds of
   * identifier, so matching one against the other is a category error that only ever
   * "succeeded" by coincidence — and it has no unique constraint, so the read was an
   * ordering-dependent `const [u]` over however many rows matched.
   *
   * The effect: `resolveAccountOwner` deliberately refuses to name an owner when a
   * number is ambiguous, precisely so an inbound credit is held rather than paid to
   * the wrong customer. This fallback then guessed anyway, using a legacy identifier
   * from a retired integration. Real money could be credited to the wrong wallet on
   * the strength of it.
   *
   * There is no replacement. An account number this platform cannot attribute to
   * exactly one active 9PSB account goes to manual reconciliation. Money waiting is
   * recoverable; money delivered to the wrong customer has to be clawed back from
   * somebody who did nothing wrong.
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
 * ## Why this is the least ambiguous failure in the system
 *
 * A reversal is 9PSB telling us, unprompted, that a payout we already debited the customer for did
 * not land and the funds have come BACK to PulsePay. There is no outcome to determine: the provider
 * volunteered the answer, and PulsePay is holding money it took from a customer for a transfer that
 * did not happen.
 *
 * This used to flag for admin approval and wait. Of every path that ended in that queue, this was
 * the worst one to leave there — the evidence is stronger here than anywhere else, and the customer
 * was still out of pocket until somebody opened the panel.
 *
 * ## The invariant the old note was protecting is intact
 *
 * That note said: "It deliberately does NOT credit the wallet: `storage.approveTransferRefund` is
 * the single path allowed to return a transfer's money, and crediting here as well would pay the
 * user twice."
 *
 * That reasoning is correct and is why this does not credit the wallet either.
 * `autoReverseFailedTransfer` calls `approveTransferRefund` — it is not a second crediting path, it
 * is a caller of the only one. The single-path property, the `XFER-REFUND-<id>` unique index and the
 * `refund_status` guard all still hold.
 *
 * ## Idempotency, under 9PSB's ten retries (v3.1 §9)
 *
 * Two layers, both pre-existing. `flagTransferForRefund` only acts on a transfer still `pending`, so
 * the second delivery stops there and returns `null`. If one ever got past that, the unique index
 * refuses a second credit and the whole transaction rolls back. A retry is a no-op, not a second
 * payment.
 */
/**
 * Put provider-confirmed money into the suspense register, and say so once.
 * ─────────────────────────────────────────────────────────────────────────────
 * The two callers — a known customer with no wallet row, and a credit that would breach
 * their KYC balance cap — used to be a `console.warn`/`console.error` followed by
 * releasing the mutex. Releasing is correct: the ref must be free so a retry can settle
 * it once the wallet exists or the tier is raised. But on its own it meant a confirmed
 * deposit for an IDENTIFIED customer left no durable record, so the money existed at
 * 9PSB, existed at the sender's bank, and existed nowhere here.
 *
 * ## Why not one helper for all four hold sites
 *
 * The unattributable and PND paths keep their own bespoke code. They are genuinely
 * different: the unattributable one alerts on `held.firstTime` (because the released ref
 * means the same credit is redelivered repeatedly, and paging on every copy buries the
 * first), and the PND one raises `pnd_enforced` with its own regulatory wording. Folding
 * four behaviours into one function with three flags would make the money paths harder to
 * read, not easier — and these are the paths that most need to be readable.
 *
 * ## Alerting
 *
 * Gated on `firstTime` for the same reason as the unattributable path. `attempts` comes
 * off the quarantine row itself, not from memory, so it survives a restart.
 */
async function holdConfirmedMoney(opts: {
  providerName: string;
  evt: NormalizedInboundEvent;
  /** The PROVIDER-CONFIRMED gross amount. Never the webhook's figure, never the net. */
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
       * The hold itself did not persist. Loudest available log and no credit: the ref is
       * released by the caller either way, so the provider's retry gets another chance to
       * record it.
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
 * ## Why this reports its outcome now
 *
 * It used to return `void`, and both of its failure exits — no usable reference, and a
 * reference matching no `bank_transfer` — were a `console.error` followed by a bare
 * `return`. The caller then unconditionally marked the delivery `processed`, so a
 * provider-confirmed reversal that this platform could not account for was recorded as
 * successfully handled. The money was genuinely coming back and nothing listed it.
 *
 * The caller needs to distinguish "returned" from "could not find it", so the outcome is
 * reported rather than logged, and the unmatched case becomes a durable critical
 * exception instead of a line in stdout.
 */
/**
 * Raise a security event at most once per provider reference, inside a window.
 * ─────────────────────────────────────────────────────────────────────────────
 * The reversal refusal paths release the idempotency ref by design, so 9PSB redeliver the
 * same notification up to ten times (WaaS v3.1 §9) and the queue row is independently
 * replayable up to ten more. Each pass previously raised a fresh CRITICAL event, which the
 * severity map routes to an administrator email.
 *
 * Twenty copies is precisely the failure the quarantine path already avoids by gating on
 * `held.firstTime`, and the reasoning applies here with MORE force, not less: this is the
 * alert that may mean somebody is using our webhook credential to pull money out. Burying
 * it under copies of itself is how it ends up in a filtered folder.
 *
 * The dedupe is a database lookup rather than anything in memory, because the condition
 * being deduplicated outlives the process — that is exactly why the event repeats. A window
 * rather than "ever", so a genuinely new occurrence weeks later still pages.
 *
 * A failed check is deliberately treated as "not yet alerted". A missed alert on this path
 * is worse than a duplicate one.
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
    /* Could not check — fall through and alert. A duplicate beats a silence here. */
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
    // Do not guess which transfer this belongs to — a wrong match would refund
    // the wrong customer. Surface it loudly for a human instead.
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
     * Flagged but not credited, which is the only branch here that still needs a person. Left in
     * the admin queue with the reason attached; `autoReverseFailedTransfer` has already logged the
     * detail.
     */
    console.error(
      `${tag} Reversal matched transfer #${transfer.id} but the automatic return did not apply — ` +
        `it is in the admin refund queue.`,
    );
  } else {
    // Already non-pending: either a retry of this same reversal, or the transfer
    // was already resolved. Either way there is nothing more to do.
    console.log(
      `${tag} Reversal for transfer #${transfer.id} ignored — status is "${transfer.status}", ` +
        `not pending (already handled or duplicate delivery).`,
    );
  }

  /*
   * Matched, whichever of the three branches ran. All three are legitimately "handled":
   * returned, flagged into the admin queue with a reason, or already terminal. Only a
   * transfer we could not identify at all is an exception, and that returned above.
   */
  return { matched: true, ref };
}

/**
 * How one reported upgrade status should be read.
 *
 * The vocabulary lives here, once, because two separate places now need to agree on
 * it: this promotion path, and the check that the webhook body and 9PSB's status API
 * are telling the same story. Restating the lists in both is how they drift.
 *
 * 9PSB's confirmed §9b bodies use "Completed" and "Declined"; the v3 PDF used
 * "APPROVED". Every documented spelling is accepted — matching only "APPROVED" once
 * meant a genuinely completed upgrade was recorded as a FAILURE, permanently freezing
 * the customer's KYC state and balance cap.
 *
 * "SUCCESS"/"SUCCESSFUL" are deliberately classed as pending, NOT as approval. They
 * are how 9PSB describes a successful API envelope: `upgrade_status` returns
 * `data.status: "Successful"` while `data.message` still reads "Pending". Counting
 * them as approval granted Tier 2 on unreviewed upgrades.
 */
export type UpgradeOutcome = "approved" | "declined" | "pending" | "unrecognised";

/*
 * Exported for the scheduled reconciler (../kycUpgradeReconciler), which polls
 * 9PSB for upgrades whose webhook never arrived. It must reach the SAME verdict
 * from the same string as the webhook path does — a second copy of this ladder is
 * how the poller would start granting Tier 2 on a status the webhook treats as
 * pending, or vice versa.
 */
export function classifyUpgradeStatus(raw: string | null | undefined): UpgradeOutcome {
  const status = String(raw ?? "").trim().toUpperCase();
  if (!status) return "unrecognised";

  /*
   * ── Stage 1: exact tokens ──────────────────────────────────────────────────
   *
   * The values 9PSB put in the `status` field of their webhooks. Highest
   * confidence, and — for APPROVAL — very nearly the only route in. See stage 2.
   */
  if (["APPROVED", "COMPLETED", "COMPLETE"].includes(status)) return "approved";
  if (["DECLINED", "REJECTED", "FAILED"].includes(status)) return "declined";
  if (["PENDING", "IN_REVIEW", "PROCESSING", "SUCCESS", "SUCCESSFUL"].includes(status)) {
    return "pending";
  }

  /*
   * ── Stage 2: sentences ─────────────────────────────────────────────────────
   *
   * `upgrade_status` answers in PROSE, not tokens. 9PSB's own documented
   * submission response carries:
   *
   *   "data": { "message": "Your request is now under review" }
   *
   * Against exact matching alone that is `unrecognised` — which is not a harmless
   * mislabel. `unrecognised` is deliberately loud: it raises
   * `kyc_upgrade_status_unrecognised` at HIGH severity because it can mean every
   * upgraded customer is silently stuck on Tier 1. Applied to the NORMAL pending
   * state it would fire for every customer under review, on every hourly pass —
   * an alert flood, which is the failure mode that already had to be fixed once
   * when admin notification emails became unreadable noise. A control nobody reads
   * is not a control.
   *
   * THE ORDER OF THESE THREE CHECKS IS A SAFETY PROPERTY, not a style choice.
   *
   *   1. Refusal first. A decline reason is free text ("Reason for the
   *      decline....") and could contain almost anything, including the word
   *      "completed". Testing for approval before refusal would let
   *      "Declined: documents not completed" grant Tier 2.
   *   2. Then pending, so anything still under review is recognised as such.
   *   3. Approval LAST, and only via a phrase specific enough that no refusal or
   *      progress message could produce it.
   *
   * Both mistakes this ordering can still make are recoverable. A wrong "declined"
   * leaves the customer able to edit and resubmit — 9PSB have confirmed upgrade
   * data can be edited after a DECLINE — and a wrong "pending" changes nothing and
   * alerts after 72 hours. A wrong "approved" raises a balance cap and issues a
   * card against an identity nobody checked, and leaves a record indistinguishable
   * from a legitimate upgrade. Only one of the three is irreversible.
   */

  // 1. Refusal.
  if (/DECLIN|REJECT|UNSUCCESSFUL|\bFAIL(ED|URE)?\b/.test(status)) return "declined";

  // 2. Still being looked at.
  if (/UNDER REVIEW|IN REVIEW|\bPENDING\b|IN PROGRESS|PROCESSING|AWAITING/.test(status)) {
    return "pending";
  }

  /*
   * 3. Approval, from their documented completion message only:
   *    "Account upgraded to tierX".
   *
   * Anchored on the whole phrase rather than on "COMPLETED", because a bare
   * substring test is genuinely dangerous here — "INCOMPLETE" contains "COMPLETE",
   * and "NOT COMPLETED" contains "COMPLETED". Requiring the words 9PSB actually
   * send cannot be produced by either.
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
 * The customer behind a 9PSB account number, or null.
 *
 * Shared by the promotion path and the anomaly alerts so those alerts can name the
 * affected customer. An alert carrying only an account number makes whoever reads it
 * run this query by hand before they can do anything about it.
 */
async function userIdForAccount(accountNumber: string): Promise<string | null> {
  /*
   * Through the strict resolver, like every other attribution in this file.
   *
   * This was a second unguarded first-row read. It names the customer on the security
   * event recorded when 9PSB's webhook disagrees with our own tier record — so on an
   * ambiguous number it would have attached that audit trail to an arbitrary person.
   * An audit record naming the wrong customer is worse than one naming nobody, because
   * the first is believed.
   */
  return storage.resolveAccountOwner(accountNumber);
}

/**
 * §9b — persist the KYC tier change 9PSB reports.
 *
 * Exported so the scheduled reconciler can promote a customer through this exact
 * function rather than writing `users` itself. Everything that makes a promotion
 * correct lives here — the GREATEST() guard against demoting a Tier 3 customer,
 * `ninVerified`, the compliance re-rating, and the security event for an
 * unrecognised status — and a poller with its own UPDATE would have none of it.
 */
/**
 * Identity Vault: the NIN record is created ONLY here (and on a synchronous wallet_upgrade
 * SUCCESS), i.e. once 9PSB itself has approved the submission — via this authenticated webhook,
 * re-confirmed with upgrade_status, or the reconciler's own upgrade_status query.
 *
 * The number recorded is the one PulsePay SENT for the attempt being answered (its
 * identity_submission_snapshots row), never `users.nin_encrypted`, which a resubmission can change
 * under a pending decision. 9PSB's notification carries no submission id, so if the customer made
 * more than one submission with different numbers since the last decision, which one 9PSB approved
 * is genuinely unknown: the vault then records a REVIEW event for staff and writes no record.
 *
 * Idempotent per attempt (`upgradeDedupeKey`). `attemptAt` is captured BEFORE the tier change
 * commits, so a resubmission racing this delivery cannot re-label it. Never throws.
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
   * PENDING is a known, expected state — the upgrade is queued for review. It is
   * neither an approval nor a decline, so the customer's KYC state is left exactly
   * as it is, and this is not warned about: a webhook arriving while the review is
   * still open is normal operation, not a provider surprise.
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
     * An unrecognised status must not be treated as a decline — that would wrongly
     * mark a real customer's identity FAILED. So nothing is changed, which is the
     * safe choice for the individual record and a dangerous one for the business:
     * if this string is how 9PSB has started spelling an approval, then every
     * upgraded customer silently stays on Tier 1 — Tier 1 limits, no virtual card —
     * after passing verification, and the only trace is a log line nobody reads.
     *
     * The customer cannot report it (their side looks like "still reviewing") and
     * approval cannot be exercised in the sandbox at all, so this branch's first
     * real-world execution will be in production. It is therefore recorded as a
     * high-severity security event: persisted to `security_events`, visible in the
     * admin security feed, and emailed on the first occurrence.
     *
     * The account is resolved before this check so the record names the user who is
     * stuck rather than only an account number. `userId` stays nullable — an
     * unrecognised status for an account we do not know is still worth recording,
     * and is the more specific of the two anomalies.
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
   * Which tier to grant, taken from what 9PSB reported rather than assumed.
   *
   * Their confirmed approval message is "Account upgraded to tierX", so the tier is
   * stated in prose. `wallet_upgrade` serves both Tier 2 and Tier 3 — 9PSB's own
   * sample sends `"tier": "3"` with `proofOfAddressVerification` — so hardcoding 2
   * would record an approved Tier 3 review as Tier 2 and cap the customer silently.
   *
   * The fallback stays Tier 2, which is what this endpoint grants by default and what
   * every upgrade PulsePay currently submits asks for. Falling back DOWN is the safe
   * direction: it never hands out a tier, and therefore a limit or a feature, that the
   * provider did not clearly report.
   */
  const reportedTier = parsePsbUpgradedTier(evt.upgradeMessage);
  const grantedTier = reportedTier ?? PSB_UPGRADE_GRANTS_TIER;

  /*
   * Grant the tier the upgrade was for.
   *
   * This function previously wrote only `identityStatus` and
   * `kycRejectionReason`. It never touched `kycTier`. 9PSB's §6a wallet_upgrade
   * is the Tier 2 (NIN) upgrade, and when it returns PENDING the tier is
   * deliberately not raised at submission time — it is meant to be raised by this
   * webhook once 9PSB approves. Because that never happened, a customer whose
   * upgrade came back PENDING and was subsequently APPROVED by the provider stayed
   * on Tier 1 permanently: Tier 1 limits, and no virtual card, which requires
   * Tier 2. From their side they had passed verification and nothing changed.
   *
   * `GREATEST` rather than a plain assignment, so this can never demote a
   * customer who has since reached Tier 3. Webhooks arrive late and out of order;
   * a delayed Tier 2 approval must not undo a completed Tier 3 review.
   */
  const promotionUserId = va.userId;
  // Which submission attempt this decision answers — read BEFORE the tier change commits, so a
  // resubmission arriving meanwhile cannot re-label it. Owner-scoped (strict resolver above).
  // Identity-vault bookkeeping only: it must NEVER be able to stop the tier change below, so any
  // failure here degrades to "attempt unknown" (the vault then records a REVIEW, not a record).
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
    // Re-derive the compliance risk rating from the new tier. Without this a
    // freshly upgraded customer keeps the MEDIUM rating that "no NIN and below
    // Tier 2" gave them, which feeds the fraud engine's RISK_RATING_HIGH signal.
    try {
      const { applyComplianceRisk } = await import("../compliance");
      await applyComplianceRisk(va.userId);
    } catch (e: any) {
      console.error(`${tag} applyComplianceRisk failed for ${va.userId}:`, e?.message);
    }

    /*
     * Queue the card issuer's copy of the KYC this upgrade just approved.
     *
     * This one call site covers BOTH asynchronous approval paths: the 9PSB §9b
     * webhook and the hourly `kycUpgradeReconciler`, which deliberately applies its
     * outcomes through this same function so that every guard applies identically.
     * Hooking here rather than at the two callers is what keeps them from drifting.
     *
     * `grantedTier` is used rather than a literal 2, because 9PSB states the tier it
     * granted in the upgrade message and can grant 3; syncing the tier that was
     * actually approved is the whole point.
     *
     * Never allowed to throw: this runs inside webhook processing, and a card
     * provider must not be able to fail a KYC upgrade the customer has earned.
     */
    try {
      // The row was inserted in the promotion transaction above. This only revives an older
      // recoverable row after commit; it is not part of the durability boundary.
      await cardKyc!.retryCardKycNow(va.userId, "psb_account_upgrade_approved");
    } catch (e: any) {
      console.error(`${tag} card KYC sync wake-up failed for ${va.userId}:`, e?.message);
    }

    /*
     * ── AND TELL THE CUSTOMER, which nothing did ────────────────────────────────────────────
     *
     * The tier-upgrade emails have existed all along and were wired ONLY to the synchronous
     * paths — the ones where 9PSB decides inside the request. Every upgrade that came back
     * PENDING and was later approved by this webhook (or by the reconciler, which applies its
     * outcomes through this same function) therefore completed in silence: the customer's last
     * word on their own verification was "under review", for ever, while their limits had
     * already gone up.
     *
     * `email_outbox` proves it rather than suggests it — there are `kyc_submitted` rows and no
     * approval category at all.
     *
     * Keyed on user + tier so a redelivered webhook, an overlapping reconciler pass and a retry
     * cannot send three copies. The `GREATEST` promotion above is idempotent; this has to be too,
     * and `dedupeKey` is what makes that explicit rather than incidental.
     *
     * Never allowed to throw: an email queue must not be able to fail a KYC upgrade the customer
     * has earned.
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
 * Best-effort user notification. Never blocks or fails the credit.
 *
 * ## Three channels, and why push was the missing one
 *
 * Money landing in a wallet is the single most notification-worthy event PulsePay has, and this
 * function sent an email and an SMS and no push at all. So the only inbound path that pushed was
 * `GET /api/flutterwave/callback` — the browser redirect. A customer funding from the mobile app,
 * or receiving a bank transfer, got an email and nothing on their phone: no banner, and no row in
 * the in-app notifications list either, because `notifyUser` writes that row and was never called.
 *
 * ## The dedupe key is load-bearing
 *
 * A single card funding can be credited by three paths — this webhook, `/api/wallet/fund-card/verify`
 * and the browser callback — and `creditNoteTag` collapses all three onto one marker
 * (`card_ref:<reference>`) precisely so only one of them wins. The notification has to collapse the
 * same way, or the customer gets one credit and up to three identical banners.
 *
 * `notifyUser` enforces that through `UNIQUE (dedupe_key)`, so the key has to be IDENTICAL across
 * the paths, not merely similar. `wallet-funded:${reference}` is the key the callback already used,
 * and for a `card_credit` this event's `providerRef` IS that reference — `FlutterwaveInboundWebhook`
 * sets `providerRef: evt.txRef`, our own `tx_ref`. Bank credits use a different prefix because they
 * are a different event with no competing paths.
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
   * Push and the in-app row FIRST, and above the email guard below.
   *
   * The guard is `if (!u?.email) return`, and it used to be the first statement in this function —
   * so a customer with no email address on file received nothing at all for money arriving. Push
   * needs no email, so putting it after that return would have inherited a bug that has nothing to
   * do with push.
   *
   * `void`, not awaited: `notifyUser` cannot throw by contract, its result is advisory, and the
   * credit has already committed by the time we are here. Awaiting it would only add latency to a
   * webhook that providers retry aggressively on a slow ack.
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
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this exists at all
 *
 * A 9PSB electricity vend was measured returning `202 Transaction in progress` at 20.4 seconds, so
 * settling later is the NORMAL path for this product, not an edge case. And `billspayment/status`
 * returns `{ transactionStatus, description }` with no token in it — meaning that for a vend which did
 * not answer synchronously, THIS WEBHOOK IS THE ONLY WAY THE TOKEN CAN EVER REACH US. There is no
 * second chance, no requery that would recover it, and no way for a customer to obtain it from the
 * disco with only a PulsePay reference.
 *
 * That is what makes this handler's failure modes worth stating individually.
 *
 * ## What it deliberately does NOT do
 *
 * It does not move money, does not change `status`, and does not call the provider. A token arriving is
 * strong evidence the vend landed — and this codebase has already paid for the lesson that acting on
 * strong evidence is not the same as acting on a verdict. 9PSB's callbacks carry no signature, only a
 * shared Basic Auth credential, so if that credential leaked, an attacker who could mark vends
 * `completed` would be able to release held money. They can, at worst, write a wrong token onto a row
 * an operator will then investigate.
 *
 * ## The three refusals
 *
 * Each one is `failed` rather than `processed`, which releases the idempotency mutex so 9PSB's retry
 * gets another attempt. That asymmetry is the whole point: for anything else in this file a released
 * mutex risks a double credit, but a token is idempotent by nature — writing the same token twice is
 * writing it once — so retrying costs nothing and NOT retrying costs the customer their electricity.
 *
 *   unparseable reference → we cannot tell whose token this is. Guessing would write it onto another
 *                           customer's transaction, which both loses it for the payer and hands it to
 *                           somebody else.
 *   no token in the body  → nothing to record. Acking would tell 9PSB the token was delivered.
 *   row is not electricity → the reference decoded to an airtime or data transaction. Something is
 *                           wrong with the correlation and a token does not belong there.
 */
async function applyMeterToken(
  evt: NormalizedInboundEvent,
  tag: string,
  markLog: (status: "processed" | "failed" | "skipped", reason?: string) => Promise<void>,
  markQueue: (status: "done" | "failed", error?: string) => Promise<void>,
): Promise<void> {
  /*
   * Normalised on arrival, exactly as the synchronous purchase path does.
   *
   * The provider sends a labelled, pipe-joined value — and sometimes a placeholder of all zeros.
   * `meterTokenToStore` returns null for a placeholder, so the branches below treat it as "no token
   * arrived" rather than storing a number that fails at the meter with no explanation. Both routes
   * into `meter_token` therefore agree about what a token is; a filter on only one of them would be
   * a filter that works until the other one fires.
   */
  const token = meterTokenToStore(evt.meterToken) ?? "";
  const reference = evt.merchantRef ?? null;

  /*
   * Never the token itself in a log line. It is the one field in this payload that is directly worth
   * money to whoever reads it, and application logs are the least access-controlled place we have.
   */
  const shape = token ? `${token.length} chars` : "empty";
  /*
   * A non-reversible digest, for the log lines below that need to be able to say
   * "this is the same token as the one in that other line" without carrying it.
   *
   * The error paths further down used to print `token=${token}` in full, and that was
   * a deliberate, well-argued exception: with no durable copy anywhere, the log line
   * was the token's only home, so redacting it would have destroyed the one artifact
   * an operator could work from.
   *
   * That trade-off no longer exists. `encodeQueuePayload` now persists the token
   * AES-256-GCM encrypted in `webhook_queue` before the ack, so every one of these
   * cases has a recoverable copy behind an audited path. The log therefore only has
   * to point at it, and a prepaid token — a bearer instrument anyone who reads it can
   * spend — has no business sitting in application logs, which are the least
   * access-controlled surface we have.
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
     * Loud, and it names the encrypted copy instead of printing the token. If we cannot identify the
     * transaction, the `webhook_queue` row for this provider reference holds the only copy of
     * something a customer has paid for, and an operator can still match it by meter number and time.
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
   * Conditional write: the row must exist, be the exact namespaced electricity vend, and NOT already
   * hold a token. Matching the full reference prevents a delayed callback from an older database era
   * attaching its token to a fresh transaction that reused the same numeric id.
   *
   * `isNull(meterToken)` is what makes this idempotent AND what makes it safe against a provider
   * resending a stale notification. The first token recorded for a transaction is the one the customer
   * has already been shown; overwriting it later would change the number under them, and if the second
   * value were wrong they would be left with a token that opens nothing and no record of the one that
   * did. First write wins, subsequent ones are reported.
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
   * Nothing claimed. Either the row already has a token (a retry, which is success), or the row is not
   * an electricity transaction we hold. Distinguished by reading it, because the two need opposite
   * responses and answering "processed" to the second would discard a real token.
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
    // A retry, or a duplicate notification. The token is already recorded, so this IS success.
    const same = row.existing === token;
    if (!same) {
      /*
       * Two DIFFERENT tokens for one transaction. Reported rather than resolved: only a person with
       * the disco's records can say which one the customer's meter will accept, and picking wrong
       * leaves them unable to use either.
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
