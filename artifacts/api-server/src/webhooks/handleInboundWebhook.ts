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

import type { Request, Response } from "express";
import { eq, sql } from "drizzle-orm";
import { db } from "../db";
import { creditNoteTag } from "../idempotency";
import { users, wallets, transactions, virtualAccounts, webhookLogs, webhookQueue, bankTransfers } from "@workspace/db";
import { storage } from "../storage";
import { toKobo } from "../flutterwave";
import { computeInboundFee } from "../fees";
import { logSecurityEvent, getClientIp } from "../securityTelemetry";
import type { InboundWebhookProvider, NormalizedInboundEvent } from "./InboundWebhookProvider";

/** KYC receiving caps by tier. Tier 3 is unlimited. */
const KYC_BALANCE_CAPS: Record<number, number> = {
  0: 20_000,
  1: 300_000,
  2: 500_000,
  3: Number.MAX_SAFE_INTEGER,
};

/** Exact amount comparison in integer minor units. Never float equality. */
function amountsDiffer(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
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
  let receiptLogId: number | null = null;
  const earlyRef =
    String(ctx.body?.nipsessionid ?? ctx.body?.data?.tx_ref ?? ctx.body?.orderref ?? "none");
  console.log(
    `${tag} ⬇ Received — event=${ctx.query?.event ?? ctx.body?.event ?? "?"} ref=${earlyRef} ip=${getClientIp(req as any)}`,
  );
  if (earlyRef !== "none") {
    try {
      const [row] = await db
        .insert(webhookLogs)
        .values({
          provider: provider.name,
          eventRef: `receipt_${earlyRef}`,
          eventType: String(ctx.query?.event ?? ctx.body?.event ?? ""),
          status: "received",
        })
        .returning({ id: webhookLogs.id });
      receiptLogId = row?.id ?? null;
    } catch {
      /* duplicate receipt — already logged */
    }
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
      logSecurityEvent("webhook_signature_fail", {
        ipAddress: getClientIp(req as any),
        endpoint: `/api/webhooks/${provider.name}`,
        details: `${provider.name} inbound webhook authentication failed`,
      });
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }
    await markReceipt("auth_ok");

    const evt = provider.parse(ctx);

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
    } catch {
      // Already processed. 9PSB §9a explicitly says: if a notification was
      // previously acknowledged, still respond with success.
      console.log(`${tag} Duplicate event — already processed ref: ${evt.providerRef}`);
      res.status(200).json(provider.ack(evt));
      return;
    }

    // Durable payload queue for replay if inline processing dies.
    let queueItemId: number | null = null;
    try {
      const [q] = await db
        .insert(webhookQueue)
        .values({
          provider: provider.name,
          payload: JSON.stringify(ctx.body),
          headers: JSON.stringify({ auth: "[redacted]" }),
          status: "processing",
        })
        .returning({ id: webhookQueue.id });
      queueItemId = q?.id ?? null;
    } catch {
      /* non-fatal */
    }

    const markLog = async (status: "processed" | "failed" | "skipped") => {
      if (!webhookLogId) return;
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
    res.status(200).json(provider.ack(evt));

    // ── 5+ Async: confirm, then credit ─────────────────────────────────────
    setImmediate(async () => {
      try {
        // Account-upgrade notifications move no money.
        if (evt.kind === "account_upgrade") {
          const confirmation = await provider.confirm(evt).catch(() => null);
          if (!confirmation?.confirmed) {
            console.warn(`${tag} Upgrade not confirmed for ${evt.accountNumber} — ignoring`);
            await markLog("skipped");
            await markQueue("done");
            return;
          }
          // Prefer the status the provider's status API reported over the
          // unverified webhook body.
          await applyAccountUpgrade(
            { ...evt, upgradeStatus: confirmation.upgradeStatus ?? evt.upgradeStatus },
            tag,
          );
          await markLog("processed");
          await markQueue("done");
          return;
        }

        // Reversal of an outbound payout — never credits a wallet here.
        if (evt.kind === "reversal") {
          await applyPayoutReversal(evt, tag);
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
          await markLog("failed");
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

        // ── 6. Zero-trust amount: provider's number wins ───────────────────
        const authoritativeAmount = confirmation.amount ?? evt.amount;
        if (!authoritativeAmount) {
          console.error(`${tag} No amount available for ${evt.providerRef} — NOT credited.`);
          await markLog("failed");
          await markQueue("failed", "missing amount");
          return;
        }
        if (amountsDiffer(confirmation.amount, evt.amount)) {
          console.warn(
            `${tag} ⚠ AMOUNT MISMATCH ref=${evt.providerRef} ` +
              `webhook=₦${evt.amount} confirmed=₦${confirmation.amount} — crediting CONFIRMED amount.`,
          );
        }

        let amount: number;
        try {
          amount = toKobo(authoritativeAmount) / 100;
        } catch {
          console.error(`${tag} Unparseable amount "${authoritativeAmount}" — NOT credited.`);
          await markLog("failed");
          await markQueue("failed", "unparseable amount");
          return;
        }
        if (!(amount > 0)) {
          await markLog("skipped");
          await markQueue("done");
          return;
        }

        // ── Resolve the owning user ────────────────────────────────────────
        const userId = await resolveUserId(evt, tag);
        if (!userId) {
          console.error(
            `${tag} Could not attribute ${evt.providerRef} to a user — manual reconciliation required.`,
          );
          await markLog("failed");
          await markQueue("failed", "unattributable");
          return;
        }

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
          console.warn(`${tag} No wallet for user ${userId}`);
          await markLog("failed");
          await markQueue("failed", "wallet not found");
          return;
        }

        // Module 1: inbound funding fee (0 unless an admin enables it).
        const inboundFee = await computeInboundFee(amount);
        const netCredit = parseFloat((amount - inboundFee).toFixed(2));

        // ── 7. Credit once, under lock, with the KYC cap enforced ──────────
        const [capUser] = await db
          .select({ kycTier: users.kycTier })
          .from(users)
          .where(eq(users.id, userId));
        const capLimit = KYC_BALANCE_CAPS[capUser?.kycTier ?? 0] ?? KYC_BALANCE_CAPS[0];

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
                `tierCap=₦${capLimit} netCredit=₦${netCredit} — NOT credited, manual reconciliation required.`,
            );
            await markLog("failed");
            await markQueue("failed", "CAP_EXCEEDED");
            return;
          }
          throw err;
        }

        if (inboundFee > 0) {
          await storage.recordRevenue(
            "inbound_fee",
            inboundFee,
            evt.providerRef,
            `Inbound funding fee on ₦${amount} (net credited ₦${netCredit})`,
          );
        }

        // Payment-source telemetry for reconciliation (Module 4 §4).
        console.log(
          `${tag} 💰 ref=${evt.providerRef} user=${userId} sender="${evt.senderName ?? "?"}" ` +
            `senderAcct=${evt.senderAccountNumber ?? "?"} senderBank=${evt.senderBank ?? "?"} ` +
            `credited=₦${netCredit}`,
        );
        await markLog("processed");
        await markQueue("done");

        await notifyCredit(userId, netCredit, evt, updated).catch(() => {});
      } catch (err: any) {
        console.error(`${tag} Async processing error:`, err?.stack ?? err?.message);
        await markLog("failed");
        await markQueue("failed", err?.message);
      }
    });
  } catch (err: any) {
    console.error(`${tag} Sync error:`, err?.stack ?? err?.message);
    // Ack anyway so the provider does not retry-storm a bug on our side.
    if (!res.headersSent) res.status(200).json(provider.ack());
  }
}

/**
 * Map an event to the owning user.
 *   bank_credit — via the destination NUBAN on virtual_accounts
 *   card_credit — via the userId WE embedded in the charge metadata
 */
async function resolveUserId(evt: NormalizedInboundEvent, tag: string): Promise<string | null> {
  if (evt.kind === "card_credit") {
    const meta = (evt.raw as any)?.data?.meta ?? {};
    const userId = meta.userId ?? meta.user_id;
    return userId ? String(userId) : null;
  }

  if (!evt.accountNumber) return null;

  const [va] = await db
    .select({ userId: virtualAccounts.userId })
    .from(virtualAccounts)
    .where(eq(virtualAccounts.accountNumber, evt.accountNumber));
  if (va?.userId) return va.userId;

  // Fall back to the reference stored on the user record.
  const [u] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.walletAccountReference, evt.accountNumber));
  if (u?.id) return u.id;

  console.warn(`${tag} No virtual account matches ${evt.accountNumber}`);
  return null;
}

/**
 * Route a payout reversal into the EXISTING admin-approved refund workflow.
 *
 * A reversal means a payout we already debited the user for did not land, so the
 * money has come back to us. It deliberately does NOT credit the wallet:
 * `storage.approveTransferRefund` is the single path allowed to return a
 * transfer's money, and crediting here as well would pay the user twice.
 *
 * `flagTransferForRefund` is idempotent — it only acts on a transfer still
 * `pending` — so 9PSB's retries (up to 5) cannot queue multiple refunds.
 */
async function applyPayoutReversal(evt: NormalizedInboundEvent, tag: string): Promise<void> {
  const ref = evt.reversalOriginalRef ?? evt.merchantRef ?? evt.providerRef;
  if (!ref) {
    console.error(`${tag} Reversal with no usable reference — manual reconciliation required.`);
    return;
  }

  const [transfer] = await db
    .select({ id: bankTransfers.id, status: bankTransfers.status, amount: bankTransfers.amount })
    .from(bankTransfers)
    .where(eq(bankTransfers.gatewayReference, ref));

  if (!transfer) {
    // Do not guess which transfer this belongs to — a wrong match would refund
    // the wrong customer. Surface it loudly for a human instead.
    console.error(
      `${tag} REVERSAL for reference ${ref} matches no bank_transfer. ` +
        `Amount ${evt.amount ?? "?"}. MANUAL RECONCILIATION REQUIRED.`,
    );
    return;
  }

  const flagged = await storage.flagTransferForRefund(
    transfer.id,
    `9PSB reversal received (ref ${ref})${evt.narration ? `: ${evt.narration}` : ""}`,
  );

  if (flagged?.flagged) {
    console.log(
      `${tag} Reversal matched transfer #${transfer.id} (₦${transfer.amount}) — ` +
        `flagged REQUESTED for admin refund approval. Wallet NOT credited automatically.`,
    );
  } else {
    // Already non-pending: either a retry of this same reversal, or the transfer
    // was already resolved. Either way there is nothing more to do.
    console.log(
      `${tag} Reversal for transfer #${transfer.id} ignored — status is "${transfer.status}", ` +
        `not pending (already handled or duplicate delivery).`,
    );
  }
}

/** §9b — persist the KYC tier change 9PSB reports. */
async function applyAccountUpgrade(evt: NormalizedInboundEvent, tag: string): Promise<void> {
  if (!evt.accountNumber) return;
  // 9PSB's integration guide reports "Completed" or "Declined"; the v3 PDF used
  // "APPROVED". Accept every documented spelling — matching only "APPROVED"
  // meant a genuinely completed upgrade was recorded as a FAILURE, permanently
  // freezing the user's KYC state and balance cap.
  const status = String(evt.upgradeStatus ?? "").toUpperCase();
  const approved = ["APPROVED", "COMPLETED", "COMPLETE", "SUCCESS", "SUCCESSFUL"].includes(status);
  const declined = ["DECLINED", "REJECTED", "FAILED"].includes(status);
  if (!approved && !declined) {
    // An unrecognised status must not be silently treated as a decline — that
    // would wrongly mark a user's identity as FAILED.
    console.warn(
      `${tag} Unrecognised upgrade status "${evt.upgradeStatus}" for ${evt.accountNumber} — ` +
        `leaving KYC state unchanged. Add this status if 9PSB has introduced it.`,
    );
    return;
  }

  const [va] = await db
    .select({ userId: virtualAccounts.userId })
    .from(virtualAccounts)
    .where(eq(virtualAccounts.accountNumber, evt.accountNumber));
  if (!va?.userId) {
    console.warn(`${tag} Upgrade for unknown account ${evt.accountNumber}`);
    return;
  }

  await db
    .update(users)
    .set({
      identityStatus: approved ? "VERIFIED" : "FAILED",
      kycRejectionReason: approved ? null : (evt.upgradeMessage ?? "Upgrade declined by 9PSB"),
      updatedAt: new Date(),
    })
    .where(eq(users.id, va.userId));

  console.log(
    `${tag} Account upgrade ${approved ? "APPROVED" : "DECLINED"} for user ${va.userId}` +
      (approved ? "" : ` — ${evt.upgradeMessage ?? ""}`),
  );
}

/** Best-effort user notification. Never blocks or fails the credit. */
async function notifyCredit(
  userId: string,
  amount: number,
  evt: NormalizedInboundEvent,
  updated: any,
): Promise<void> {
  const [u] = await db
    .select({ email: users.email, firstName: users.firstName, phone: users.phone })
    .from(users)
    .where(eq(users.id, userId));
  if (!u?.email) return;

  const { sendEmail, depositReceivedEmailHtml } = await import("../email");
  const { sendSms, smsCreditAlert } = await import("../sms");

  const balance = updated?.wallet?.balance ?? updated?.balance ?? "0";
  const fmtAmt = `₦${amount.toLocaleString("en-NG")}`;
  const source = evt.senderName || evt.senderBank || "Bank Transfer";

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
