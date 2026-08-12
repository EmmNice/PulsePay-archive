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

import * as flw from "../flutterwave";
import type {
  InboundWebhookProvider,
  InboundWebhookContext,
  NormalizedInboundEvent,
  InboundConfirmation,
} from "./InboundWebhookProvider";

export class FlutterwaveInboundWebhook implements InboundWebhookProvider {
  readonly name = "flutterwave";

  get enabled(): boolean {
    return flw.flutterwaveEnabled;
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
      // Our tx_ref is the idempotency key and carries the userId in meta.
      providerRef: evt.txRef ?? evt.providerTxId ?? "",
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

    return {
      confirmed: s.status === "SUCCESSFUL",
      amount: s.amount,
      message: s.rawStatus,
      raw: s.raw,
    };
  }

  ack(): Record<string, unknown> {
    return { success: true };
  }
}
