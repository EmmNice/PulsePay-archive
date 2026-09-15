/**
 * VTpass callback / webhook.
 * ─────────────────────────────────────────────────────────────────────────────
 * Register `https://pulsepay.com.ng/api/webhooks/vtpass` on the VTpass dashboard.
 *
 * ══ THE BODY IS NOT TRUSTED, AND CANNOT BE ══════════════════════════════════
 *
 * VTpass publishes **no authentication whatsoever** for callbacks — no HMAC, no shared secret, no
 * signature header, no documented source IP range. Their integration notes cover only the URL,
 * the method, the retry count and the acknowledgement shape. So this endpoint is, in practice,
 * an open POST that anybody on the internet can call.
 *
 * That single fact determines the whole design. The callback body confers NO authority. It is
 * treated as a nudge that names a reference, and nothing more:
 *
 *   1. extract a candidate `request_id` from the payload;
 *   2. look it up in OUR ledger — a reference we did not mint and store resolves to nothing, so a
 *      forged callback naming an arbitrary string does nothing and never even reaches VTpass;
 *   3. requery VTpass over the authenticated server-to-server API, using our own keys;
 *   4. settle through `settleVend`, the SAME function the reconciler sweep calls.
 *
 * So the worst a forged callback can achieve is to make us requery a reference we already own —
 * i.e. to ask a question we were going to ask anyway, a few minutes early. It cannot credit,
 * debit, refund or complete anything, because it does not decide any of those things.
 *
 * `settleVend` is called with `allowTerminalResolution: false` for exactly this reason: the sweep's
 * age-based "give up and refund" policy must not be reachable from an unauthenticated request, or a
 * forged callback would become a way to make PulsePay pay out.
 *
 * ── WHY IT IS STILL WORTH HAVING ─────────────────────────────────────────────
 *
 * The reconciler already resolves every pending vend, but it waits 3 minutes and then runs on a
 * schedule. A customer watching a top-up sit at "pending" experiences that delay. The callback
 * collapses it to seconds without adding a way for anything to go wrong, because it changes only
 * WHEN the authoritative check happens, never WHAT it concludes.
 *
 * ── ACKNOWLEDGEMENT ──────────────────────────────────────────────────────────
 *
 * VTpass requires exactly `{"response":"success"}` and retries up to 5 times until it gets it.
 * Their notes also say to acknowledge BEFORE starting any long-running work, so the ack is sent
 * first and the requery runs after, in the same ack-then-`setImmediate` shape the 9PSB pipeline
 * uses. A consequence worth stating: because we ack immediately, their retries are NOT our safety
 * net — the reconciler is, and it remains the authority.
 */

import type { Request, Response } from "express";
import { and, eq } from "drizzle-orm";
import { createHash } from "node:crypto";

import { webhookLogs } from "@workspace/db";
import { db } from "../db.js";
import { getClientIp, logSecurityEvent } from "../securityTelemetry.js";
import { isVtpassRequestId, vtpassConfigured } from "../vtpass.js";
import { settleByReference } from "../vtpass-bills.js";
import { invalidateVtpassCatalogue } from "../billers/vtpassCatalogue.js";

export const VTPASS_WEBHOOK_PROVIDER = "vtpass";

/** The exact body VTpass expects; anything else makes it retry. */
const ACK = { response: "success" } as const;

/**
 * Pull a VTpass `request_id` out of a callback body.
 *
 * Their documentation says only that the payload has parent keys `type` and `data` and to "look
 * out for other parent keys that may be relevant" — it does not specify where the reference sits.
 * So several plausible locations are read rather than one guessed at, and the result is then
 * validated against our own reference format, which is what actually decides whether it is real.
 */
export function extractRequestId(body: unknown): string | null {
  const b = (body ?? {}) as Record<string, any>;
  const data = (b.data ?? {}) as Record<string, any>;
  const candidates = [
    data.requestId,
    data.request_id,
    b.requestId,
    b.request_id,
    data.content?.transactions?.request_id,
    data.transactions?.request_id,
    data.transaction?.request_id,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && isVtpassRequestId(c.trim())) return c.trim();
  }
  return null;
}

/** `type`, lowercased. VTpass documents transaction-status and variation-code updates. */
export function callbackType(body: unknown): string {
  const t = (body as Record<string, unknown> | null)?.["type"];
  return typeof t === "string" ? t.trim().toLowerCase() : "";
}

/**
 * Is this a catalogue-change notification rather than a transaction update?
 *
 * Matched loosely on the word "variation" because their documented vocabulary is a prose
 * description ("Variation codes update") rather than an enumerated constant, and a type string we
 * do not recognise must fall through to the transaction path — where a missing reference makes it
 * a harmless no-op — instead of being silently dropped.
 */
export function isVariationUpdate(type: string): boolean {
  return type.includes("variation");
}

/**
 * Record the delivery. Mirrors the `receipt_<ref>` convention in handleInboundWebhook.ts so a
 * VTpass callback is visible in the same place as every other provider's, and so the forensic
 * trace can find it — `normaliseEventRef` already strips this prefix.
 */
/**
 * A stable receipt key for a callback naming no request id.
 *
 * A digest, not a clock reading. This was `unref_${Date.now()}`, which is unique per DELIVERY
 * rather than per EVENT — so VTpass's retries of one unreferenced callback wrote a new receipt row
 * each time, nothing could correlate them, and the duplicate-insert `catch` in `recordReceipt`
 * (whose whole purpose is to recognise a retry) could never fire.
 *
 * The payload is hashed, never inspected. This handler decides nothing from the body — the
 * reference is the only thing taken from it, and the outcome always comes from an authenticated
 * requery.
 */
function unreferencedReceiptKey(payload: unknown, type: string): string {
  return `unref:${createHash("sha256")
    .update(JSON.stringify({ type, payload: payload ?? null }))
    .digest("hex")
    .slice(0, 32)}`;
}

async function recordReceipt(ref: string, type: string): Promise<number | null> {
  try {
    const [row] = await db
      .insert(webhookLogs)
      .values({
        provider: VTPASS_WEBHOOK_PROVIDER,
        eventRef: `receipt_${ref}`,
        eventType: type.slice(0, 120) || "unknown",
        status: "received",
      })
      .returning({ id: webhookLogs.id });
    return row?.id ?? null;
  } catch {
    // A duplicate receipt is a retry of a delivery we already logged. Nothing to do.
    return null;
  }
}

async function markReceipt(id: number | null, status: string): Promise<void> {
  if (!id) return;
  await db.update(webhookLogs).set({ status }).where(eq(webhookLogs.id, id)).catch(() => {});
}

export async function handleVtpassCallback(req: Request, res: Response): Promise<void> {
  const type = callbackType(req.body);
  const ref = extractRequestId(req.body);
  const ip = getClientIp(req as any);

  console.log(
    `[VTpass Callback] ⬇ type="${type || "none"}" ref=${ref ?? "none"} ip=${ip}` +
      // The body is third-party content and may carry a customer's phone number. Shape only.
      ` keys=[${Object.keys((req.body ?? {}) as object).join(",")}]`,
  );

  const receiptRef = ref ?? unreferencedReceiptKey(req.body, type);
  const receiptId = await recordReceipt(receiptRef, type);

  /*
   * Acknowledge FIRST, in the exact shape VTpass requires, before any requery. Their notes ask for
   * a prompt acknowledgement ahead of downstream work, and a slow ack would earn 5 retries of work
   * we are already doing.
   */
  res.status(200).json(ACK);

  setImmediate(async () => {
    try {
      if (isVariationUpdate(type)) {
        /*
         * A catalogue change. Dropping the cached variations is the whole response — the next
         * customer to open the data or TV screen repopulates it from VTpass. Nothing about money.
         */
        invalidateVtpassCatalogue();
        await markReceipt(receiptId, "processed");
        console.log("[VTpass Callback] variation update — VTpass catalogue cache invalidated");
        return;
      }

      if (!ref) {
        /*
         * No reference we recognise. Either a callback shape we do not handle, or somebody probing
         * the endpoint. Recorded and dropped — there is nothing to act on, and guessing which
         * transaction was meant is exactly the guess that must never be made here.
         */
        await markReceipt(receiptId, "ignored_no_reference");
        logSecurityEvent("webhook_signature_fail", {
          severity: "low",
          ipAddress: ip,
          endpoint: "/api/webhooks/vtpass",
          details:
            `VTpass callback carried no recognisable request_id (type="${type || "none"}"). ` +
            `Ignored. VTpass publishes no signature scheme, so an unattributable callback is ` +
            `expected noise rather than proof of an attack.`,
        }).catch(() => {});
        return;
      }

      if (!vtpassConfigured()) {
        // Cannot requery without credentials, and the body alone is never enough to act on.
        await markReceipt(receiptId, "skipped_unconfigured");
        console.warn(`[VTpass Callback] ${ref}: VTpass is not configured — cannot requery, ignoring.`);
        return;
      }

      /*
       * The authoritative step. `settleByReference` looks the reference up in our own ledger, and
       * only then requeries VTpass and applies the shared settlement rules.
       */
      const { outcome, transactionId } = await settleByReference(ref, "callback");
      await markReceipt(receiptId, outcome === "not_ours" ? "ignored_unknown_ref" : outcome);

      if (outcome === "not_ours") {
        console.warn(
          `[VTpass Callback] ${ref}: no VTpass transaction with that reference — ignoring. ` +
            `(Expected for a callback about a vend from another environment, or a forged request.)`,
        );
        return;
      }
      console.log(`[VTpass Callback] ${ref} → tx ${transactionId} settled as "${outcome}"`);
    } catch (err: any) {
      /*
       * Release the receipt so a later delivery can retry, and let the reconciler own the row —
       * it will requery the same reference on its next sweep regardless. Never rethrown: the
       * response has already been sent.
       */
      await markReceipt(receiptId, "failed");
      console.error(
        `[VTpass Callback] handling failed for ref=${ref ?? "none"}: ${String(err?.message ?? err)}. ` +
          `The reconciler will resolve this row on its next sweep.`,
      );
    }
  });
}

/**
 * Has a callback ever been delivered? Used by the diagnostic route so an operator can tell
 * "the URL is not registered" from "the URL is registered and nothing has happened yet".
 */
export async function lastVtpassCallbackAt(): Promise<Date | null> {
  const [row] = await db
    .select({ at: webhookLogs.processedAt })
    .from(webhookLogs)
    .where(and(eq(webhookLogs.provider, VTPASS_WEBHOOK_PROVIDER)))
    .orderBy(webhookLogs.id)
    .limit(1);
  return row?.at ?? null;
}
