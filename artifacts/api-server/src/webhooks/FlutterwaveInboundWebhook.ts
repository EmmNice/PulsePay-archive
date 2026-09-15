/**
 * Flutterwave inbound webhook provider (card/ATM funding settlements).
 *
 * Scope reminder: Flutterwave is the FALLBACK provider, authorized only for
 * card/ATM wallet funding and bill payments. It must never be used for
 * bank-transfer inflows to a NUBAN — 9PSB owns those.
 *
 * Auth: Flutterwave does not HMAC the body; it echoes the dashboard-configured
 * secret hash in the `verif-hash` header. See flutterwave.verifyWebhookSignature.
 */

import { createHash } from "node:crypto";

import * as flw from "../flutterwave";
import type {
  InboundWebhookProvider,
  InboundWebhookContext,
  NormalizedInboundEvent,
  InboundConfirmation,
} from "./InboundWebhookProvider";

export class FlutterwaveInboundWebhook implements InboundWebhookProvider {
  readonly name = "flutterwave";

  /*
   * Both secrets, not just the API key.
   *
   * This returned `flw.flutterwaveEnabled`, which is derived from FLW_SECRET_KEY —
   * but `authenticate()` needs FLW_SECRET_HASH. With the key set and the hash unset
   * the route reported itself enabled and then answered 401 to every genuine
   * delivery, so inbound settlements were silently dropped and the only trace was
   * webhook_signature_fail noise that reads like an attack. Reporting "not
   * configured" is the difference between a 503 an operator can act on and a hole
   * nobody notices.
   */
  get enabled(): boolean {
    return flw.flutterwaveEnabled && !!(process.env.FLW_SECRET_HASH ?? "").trim();
  }

  authenticate(ctx: InboundWebhookContext): boolean {
    const header = ctx.headers["verif-hash"];
    return flw.verifyWebhookSignature(Array.isArray(header) ? header[0] : header);
  }

  parse(ctx: InboundWebhookContext): NormalizedInboundEvent {
    const evt = flw.parseWebhookEvent(ctx.body ?? {});

    // Only completed charges move money.
    if (evt.event !== "charge.completed") {
      return {
        kind: "ignored",
        providerRef: evt.providerTxId ?? evt.txRef ?? `unknown:${Date.now()}`,
        raw: ctx.body,
      };
    }

    const d: any = (ctx.body as any)?.data ?? {};
    return {
      kind: "card_credit",
      /*
       * Our tx_ref is the idempotency key and carries the userId in meta.
       *
       * The fallback was `""`, and an empty string is FALSY — so a completed charge naming
       * neither a tx_ref nor a provider transaction id was read by `handleInboundWebhook` as
       * "nothing to key on, nothing to do": acked `200`, no wallet credited, no quarantine, no
       * alert, and Flutterwave stop retrying. A content digest is stable across retries and
       * distinct between charges, so the delivery is recorded and refused rather than dropped.
       */
      providerRef:
        evt.txRef ??
        evt.providerTxId ??
        `unref:flw:${createHash("sha256")
          .update(JSON.stringify(ctx.body ?? {}))
          .digest("hex")
          .slice(0, 32)}`,
      merchantRef: evt.txRef,
      amount: evt.amount,
      currency: evt.currency ?? "NGN",
      senderName: d?.card?.issuer ? String(d.card.issuer) : undefined,
      senderAccountNumber: d?.card?.last_4digits ? `••${d.card.last_4digits}` : undefined,
      senderBank: d?.card?.type ? String(d.card.type) : undefined,
      narration: "Card funding",
      raw: ctx.body,
    };
  }

  async confirm(evt: NormalizedInboundEvent): Promise<InboundConfirmation> {
    const providerTxId = (evt.raw as any)?.data?.id;
    const s = providerTxId
      ? await flw.verifyTransactionById(providerTxId)
      : await flw.verifyTransactionByReference(evt.providerRef);

    if (String(s.currency).toUpperCase() !== "NGN") {
      return { confirmed: false, message: `unexpected currency ${s.currency}`, raw: s.raw };
    }

    /*
     * Refuse a body that pairs one transaction's id with another's reference.
     *
     * `providerTxId` comes from the webhook body and decides WHICH transaction we
     * verify, while `evt.providerRef` (our tx_ref) is what the credit is deduped
     * and attributed by. Nothing previously required the two to describe the same
     * transaction, so a caller could quote a real successful transaction id under a
     * reference of their choosing. Flutterwave tells us the tx_ref it holds for
     * that id; if it disagrees with the one we were sent, the delivery is not
     * describing a transaction we recognise.
     */
    if (s.txRef && evt.providerRef && s.txRef !== evt.providerRef) {
      return {
        confirmed: false,
        message: `tx_ref mismatch: webhook said ${evt.providerRef}, provider holds ${s.txRef}`,
        raw: s.raw,
      };
    }

    // Beneficiary from the VERIFIED payload's metadata, never the webhook body.
    const verifiedMeta = (s.meta ?? {}) as Record<string, unknown>;
    const verifiedUserId = verifiedMeta.userId ?? verifiedMeta.user_id;

    return {
      confirmed: s.status === "SUCCESSFUL",
      amount: s.amount,
      message: s.rawStatus,
      beneficiaryUserId: verifiedUserId ? String(verifiedUserId) : null,
      merchantRef: s.txRef || null,
      raw: s.raw,
    };
  }

  ack(): Record<string, unknown> {
    return { success: true };
  }
}
