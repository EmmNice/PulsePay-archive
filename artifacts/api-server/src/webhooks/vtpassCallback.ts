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

const ACK = { response: "success" } as const;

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

export function callbackType(body: unknown): string {
  const t = (body as Record<string, unknown> | null)?.["type"];
  return typeof t === "string" ? t.trim().toLowerCase() : "";
}

export function isVariationUpdate(type: string): boolean {
  return type.includes("variation");
}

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
      ` keys=[${Object.keys((req.body ?? {}) as object).join(",")}]`,
  );

  const receiptRef = ref ?? unreferencedReceiptKey(req.body, type);
  const receiptId = await recordReceipt(receiptRef, type);

  res.status(200).json(ACK);

  setImmediate(async () => {
    try {
      if (isVariationUpdate(type)) {
        invalidateVtpassCatalogue();
        await markReceipt(receiptId, "processed");
        console.log("[VTpass Callback] variation update — VTpass catalogue cache invalidated");
        return;
      }

      if (!ref) {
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
        await markReceipt(receiptId, "skipped_unconfigured");
        console.warn(`[VTpass Callback] ${ref}: VTpass is not configured — cannot requery, ignoring.`);
        return;
      }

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
      await markReceipt(receiptId, "failed");
      console.error(
        `[VTpass Callback] handling failed for ref=${ref ?? "none"}: ${String(err?.message ?? err)}. ` +
          `The reconciler will resolve this row on its next sweep.`,
      );
    }
  });
}

export async function lastVtpassCallbackAt(): Promise<Date | null> {
  const [row] = await db
    .select({ at: webhookLogs.processedAt })
    .from(webhookLogs)
    .where(and(eq(webhookLogs.provider, VTPASS_WEBHOOK_PROVIDER)))
    .orderBy(webhookLogs.id)
    .limit(1);
  return row?.at ?? null;
}
