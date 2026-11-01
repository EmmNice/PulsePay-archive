import { createHash } from "node:crypto";

import * as flw from "../flutterwave";
import { creditableCardAmount } from "../payment/cardSettlement";
import type {
  InboundWebhookProvider,
  InboundWebhookContext,
  NormalizedInboundEvent,
  InboundConfirmation,
} from "./InboundWebhookProvider";

export class FlutterwaveInboundWebhook implements InboundWebhookProvider {
  readonly name = "flutterwave";

  get enabled(): boolean {
    return flw.flutterwaveEnabled && !!(process.env.FLW_SECRET_HASH ?? "").trim();
  }

  authenticate(ctx: InboundWebhookContext): boolean {
    const header = ctx.headers["verif-hash"];
    return flw.verifyWebhookSignature(Array.isArray(header) ? header[0] : header);
  }

  parse(ctx: InboundWebhookContext): NormalizedInboundEvent {
    const evt = flw.parseWebhookEvent(ctx.body ?? {});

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

    if (s.txRef && evt.providerRef && s.txRef !== evt.providerRef) {
      return {
        confirmed: false,
        message: `tx_ref mismatch: webhook said ${evt.providerRef}, provider holds ${s.txRef}`,
        raw: s.raw,
      };
    }

    const verifiedMeta = (s.meta ?? {}) as Record<string, unknown>;
    const verifiedUserId = verifiedMeta.userId ?? verifiedMeta.user_id;

    return {
      confirmed: s.status === "SUCCESSFUL",
      // Never more than Flutterwave settles to us: equal to the amount when the customer paid
      // the processing fee on top, less when the merchant bore it.
      amount: String(creditableCardAmount(s).credit),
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
