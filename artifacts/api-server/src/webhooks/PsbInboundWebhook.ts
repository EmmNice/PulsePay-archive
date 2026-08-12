/**
 * 9PSB inbound webhook provider.
 * ─────────────────────────────────────────────────────────────────────────────
 * Implemented strictly from "WALLET AS A SERVICE (Version 3)" §9, §9a, §9b, §15.
 * Every field name below is copied from those tables — nothing is inferred.
 *
 * §9  Event routing: 9PSB appends a query param to OUR webhook URL to say what
 *     kind of event it is. Supported: `?event=transfer`, `?event=account-upgrade`.
 *
 * §9  Ack contract: we MUST respond with
 *       { "success": true, "code": "00", "status": "SUCCESS", "message": "Acknowledged" }
 *     Anything else is treated as unsuccessful and retried up to 5 times.
 *
 * §9a Auth: "This webhook should be protected only using BASIC AUTH i.e.
 *     username and password" → `Authorization: Basic base64(username:password)`.
 *     NOT an HMAC. See verifyPsbWebhookBasicAuth in security.ts.
 *
 * §9a Two payload shapes for the SAME transfer event — the client picks one:
 *       SHORT: flat, lower-case keys (amount, sourceaccount, sendername,
 *              nipsessionid, accountnumbser*, narration, transactionref, orderref)
 *       LONG : nested (transaction.externalreference, order.amount,
 *              customer.account.{number,senderaccountnumber,sendername,...})
 *     * `accountnumbser` is spelled that way in the doc (a typo on their side).
 *       We accept both spellings so either build works.
 *
 * §9a "Clients are advised to call the notification_requery API to confirm every
 *      inflow notification." → confirm() below. This is what authorizes credit.
 *
 * §15 notification_requery takes { sessionID, accountNumber }, where for the
 *     LONG format the sessionID equivalent is `externalReference`.
 */

import * as psb from "../psb-waas";
import { verifyPsbWebhookBasicAuth } from "../security";
import type {
  InboundWebhookProvider,
  InboundWebhookContext,
  NormalizedInboundEvent,
  InboundConfirmation,
} from "./InboundWebhookProvider";

function str(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s === "" ? undefined : s;
}

export class PsbInboundWebhook implements InboundWebhookProvider {
  readonly name = "psb";

  get enabled(): boolean {
    // The webhook can only be authenticated when both Basic Auth credentials
    // are configured; requery additionally needs the WAAS credentials.
    return !!(process.env.PSB_WEBHOOK_USERNAME && process.env.PSB_WEBHOOK_PASSWORD);
  }

  authenticate(ctx: InboundWebhookContext): boolean {
    const header = ctx.headers["authorization"];
    return verifyPsbWebhookBasicAuth(Array.isArray(header) ? header[0] : header);
  }

  parse(ctx: InboundWebhookContext): NormalizedInboundEvent {
    const b = ctx.body ?? {};
    // §9 — the event type arrives as a query param, not in the body.
    const event = String(ctx.query?.event ?? "").toLowerCase();

    // ── §9b ACCOUNT UPGRADE ────────────────────────────────────────────────
    if (event === "account-upgrade") {
      return {
        kind: "account_upgrade",
        // The doc gives no dedicated notification id for upgrades, so key
        // idempotency on account + status, which is stable across retries.
        providerRef: `upgrade:${str(b.accountNumber) ?? "unknown"}:${str(b.status) ?? ""}`,
        accountNumber: str(b.accountNumber),
        upgradeStatus: str(b.status),
        upgradeMessage: str(b.message),
        raw: b,
      };
    }

    // ── §9a INFLOW / TRANSFER ──────────────────────────────────────────────
    if (event === "transfer") {
      const isLong = !!(b.transaction || b.order || b.customer);

      if (isLong) {
        const acct = b.customer?.account ?? {};
        // §15 note: for LONG format the sessionID equivalent is externalreference.
        const externalRef =
          str(b.transaction?.externalreference) ?? str(b.transaction?.externalReference);

        return {
          kind: "bank_credit",
          providerRef: externalRef ?? str(b.orderref) ?? "",
          merchantRef: externalRef,
          // LONG: destination is accountnumber (top level); sourceaccount is the debit account.
          accountNumber: str(b.accountnumber) ?? str(acct.number),
          amount: str(b.order?.amountpaid) ?? str(b.order?.amount) ?? str(b.amount),
          currency: str(b.order?.currency) ?? "NGN",
          senderName: str(acct.sendername),
          senderAccountNumber: str(acct.senderaccountnumber) ?? str(b.sourceaccount),
          senderBank: str(acct.senderbankname) ?? str(b.sourcebank) ?? str(acct.bank),
          narration: str(b.narration),
          raw: b,
        };
      }

      // SHORT format — flat lower-case keys.
      return {
        kind: "bank_credit",
        // §15: sessionID comes from the notification payload → nipsessionid.
        providerRef: str(b.nipsessionid) ?? str(b.transactionref) ?? str(b.orderref) ?? "",
        merchantRef: str(b.transactionref),
        // NOTE: the doc spells this "accountnumbser" (their typo). Accept both.
        accountNumber: str(b.accountnumbser) ?? str(b.accountnumber),
        amount: str(b.amount),
        currency: "NGN",
        senderName: str(b.sendername),
        senderAccountNumber: str(b.sourceaccount),
        senderBank: str(b.sourcebank),
        narration: str(b.narration),
        raw: b,
      };
    }

    // Unknown/absent event param — recognized request, but nothing to do.
    return {
      kind: "ignored",
      providerRef: str(b.nipsessionid) ?? str(b.orderref) ?? `unknown:${Date.now()}`,
      raw: b,
    };
  }

  /**
   * §15 NOTIFICATION REQUERY — the doc explicitly instructs clients to call this
   * to confirm every inflow notification. This is the zero-trust gate: a valid
   * Basic Auth header proves the caller, not the money.
   */
  async confirm(evt: NormalizedInboundEvent): Promise<InboundConfirmation> {
    // Upgrades move no money — confirm via §6 upgrade_status instead.
    if (evt.kind === "account_upgrade") {
      if (!evt.accountNumber) return { confirmed: false, message: "no accountNumber" };
      const res = await psb.upgradeStatus(evt.accountNumber);
      const status = String(res?.status ?? "").toUpperCase();
      return {
        confirmed: status === "SUCCESS",
        message: res?.message,
        raw: res,
      };
    }

    if (!evt.accountNumber || !evt.providerRef) {
      return { confirmed: false, message: "missing accountNumber or sessionID for requery" };
    }

    const res = await psb.notificationRequery(evt.accountNumber, evt.providerRef);

    // Generic 9PSB envelope: { status, responseCode, message, data }.
    // Per doc §1, "00" is the only unambiguous success code.
    const status = String(res?.status ?? "").toUpperCase();
    const code = String(res?.responseCode ?? (res as any)?.data?.responseCode ?? "");
    const d: any = (res as any)?.data ?? {};

    const confirmed = code === "00" || status === "SUCCESS";

    return {
      confirmed,
      // Prefer a provider-stated amount so we credit THEIR number, not the webhook's.
      amount: str(d.amount) ?? str(d.amountpaid) ?? str(d.transactionAmount),
      message: res?.message,
      raw: res,
    };
  }

  /**
   * §9 — exact ack body. Deviating from this makes 9PSB treat the delivery as
   * failed and retry up to 5 times.
   */
  ack(): Record<string, unknown> {
    return {
      success: true,
      code: "00",
      status: "SUCCESS",
      message: "Acknowledged",
    };
  }
}
