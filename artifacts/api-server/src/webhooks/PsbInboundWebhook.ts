import { createHash } from "crypto";
import * as psb from "../psb-waas";
import {
  verifyPsbWebhookBasicAuth,
  diagnosePsbWebhookBasicAuth,
  describePsbWebhookAuthFailure,
} from "../security";
import { logSecurityEvent } from "../securityTelemetry";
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

function resolveUpgradeFields(body: unknown): {
  accountNumber?: string;
  status?: string;
  message?: string;
  partial: boolean;
} {
  const root = (body ?? {}) as Record<string, any>;
  const candidates: Record<string, any>[] = [root];
  for (const key of ["data", "Data", "payload", "body"]) {
    const nested = root[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) candidates.push(nested);
  }

  let sawAny = false;

  for (const o of candidates) {
    if (str(o.amount) !== undefined || str(o.nipsessionid) !== undefined) continue;

    const accountNumber =
      str(o.accountNumber) ??
      str(o.account_number) ??
      str(o.accountNo) ??
      str(o.walletAccountNumber);
    const status =
      str(o.status) ?? str(o.upgradeStatus) ?? str(o.upgrade_status) ?? str(o.requestStatus);
    const message = str(o.message) ?? str(o.reason) ?? str(o.description);

    if (accountNumber || status) sawAny = true;
    if (accountNumber && status) {
      return { accountNumber, status, message, partial: false };
    }
  }

  return { partial: sawAny };
}

function unreferencedRef(kind: string, body: unknown): string {
  return `unref:${kind}:${createHash("sha256")
    .update(JSON.stringify(body ?? {}))
    .digest("hex")
    .slice(0, 32)}`;
}

function reversalFallbackRef(b: Record<string, any>): string {
  const identity = [
    str(b.accountnumber) ?? str(b.customer?.account?.number) ?? "",
    str(b.order?.amountpaid) ?? str(b.order?.amount) ?? str(b.amount) ?? "",
    str(b.narration) ?? "",
    str(b.customer?.account?.sendername) ?? "",
    str(b.sourcebank) ?? "",
    str(b.nipsessionid) ?? "",
  ].join("|");
  return `rvsl:${createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 32)}`;
}

export class PsbInboundWebhook implements InboundWebhookProvider {
  readonly name = "psb";

  get enabled(): boolean {
    return !!(process.env.PSB_WEBHOOK_USERNAME && process.env.PSB_WEBHOOK_PASSWORD);
  }

  /** The secret-free reason the check failed, for the audit trail. Pure. */
  describeAuthFailure(ctx: InboundWebhookContext): string {
    const header = ctx.headers["authorization"];
    const raw = Array.isArray(header) ? header[0] : header;
    return describePsbWebhookAuthFailure(raw);
  }

  authenticate(ctx: InboundWebhookContext): boolean {
    const header = ctx.headers["authorization"];
    const raw = Array.isArray(header) ? header[0] : header;

    const ok = verifyPsbWebhookBasicAuth(raw);

    if (!ok) {
      try {
        if (typeof diagnosePsbWebhookBasicAuth === "function") {
          const d = diagnosePsbWebhookBasicAuth(raw);
          console.warn(
            `[9PSB Webhook AUTH FAIL] reason=${d.reason} ` +
              `presentedUsername=${JSON.stringify(d.presentedUsername ?? null)} ` +
              `scheme=${JSON.stringify(d.presentedScheme ?? null)} ` +
              `usernameMatched=${d.usernameMatched ?? "n/a"} passwordMatched=${d.passwordMatched ?? "n/a"} ` +
              `expectedUserLen=${d.expectedUsernameLength ?? "n/a"} presentedUserLen=${d.presentedUsernameLength ?? "n/a"} ` +
              `expectedPassLen=${d.expectedPasswordLength ?? "n/a"} presentedPassLen=${d.presentedPasswordLength ?? "n/a"}`,
          );
        }
      } catch {
      }
    }
    return ok;
  }

  private detectEvent(
    ctx: InboundWebhookContext,
  ): "transfer" | "account-upgrade" | "reversal" | "meter-token" | "unknown" {
    const b = ctx.body ?? {};
    const hint = String(ctx.query?.event ?? "").toLowerCase().trim();

    const eventType = String((b as any).eventType ?? "").trim().toLowerCase();
    const hasTokenShape = str(b.tokenDetails) !== undefined && str(b.reference) !== undefined;
    if (hint === "meter-token" || eventType === "metertoken" || hasTokenShape) return "meter-token";

    const rootHasMoney = str(b.amount) !== undefined || str(b.nipsessionid) !== undefined;
    const upgrade = resolveUpgradeFields(b);
    if (!rootHasMoney && (hint === "account-upgrade" || upgrade.accountNumber !== undefined)) {
      return "account-upgrade";
    }

    const narration = str(b.narration) ?? "";
    if (hint === "reversal" || /(^|[^A-Z])RVSL/i.test(narration)) return "reversal";

    const hasMoney =
      str(b.amount) !== undefined ||
      str(b.order?.amount) !== undefined ||
      str(b.order?.amountpaid) !== undefined;
    const hasDestination =
      str(b.accountnumber) !== undefined ||
      str(b.accountnumbser) !== undefined ||
      str(b.customer?.account?.number) !== undefined;
    if (hint === "transfer" || (hasMoney && hasDestination)) return "transfer";

    return "unknown";
  }

  parse(ctx: InboundWebhookContext): NormalizedInboundEvent {
    const b = ctx.body ?? {};
    const event = this.detectEvent(ctx);

    if (event === "meter-token") {
      const reference = str(b.reference);
      return {
        kind: "meter_token",
        providerRef: reference
          ? `metertoken:${reference}`
          : `metertoken:unknown:${createHash("sha256").update(JSON.stringify(b ?? {})).digest("hex").slice(0, 32)}`,
        merchantRef: reference,
        meterToken: str(b.tokenDetails),
        meterCustomerId: str(b.customerId),
        meterCustomerName: str(b.customerName),
        meterBillerId: str(b.billerId),
        raw: b,
      };
    }

    if (event === "account-upgrade") {
      const u = resolveUpgradeFields(b);

      if (!u.accountNumber || !u.status) {
        const keys = Object.keys((b ?? {}) as Record<string, unknown>).join(", ");
        console.error(
          `[9PSB Webhook] Upgrade notification classified but UNREADABLE — no tier changed. ` +
            `keys=[${keys}] account=${u.accountNumber ?? "?"} status=${u.status ?? "?"}`,
        );
        void logSecurityEvent("kyc_upgrade_webhook_unparsed", {
          severity: "high",
          endpoint: "webhook:9psb:account-upgrade",
          details:
            `9PSB delivered an account-upgrade notification we could not read: ` +
            `${u.accountNumber ? "account " + u.accountNumber : "NO account number"}, ` +
            `${u.status ? 'status "' + u.status + '"' : "NO status"}. Top-level keys were ` +
            `[${keys}]. The confirmed §9b shape is {accountNumber, status, message} — see ` +
            `docs/9psb-tier2-lifecycle.md. NO customer was promoted and no tier was inferred. ` +
            `If this is firing, every approval in this shape is being lost: compare the payload ` +
            `against the doc, widen resolveUpgradeFields, or ask 9PSB what changed.`,
        }).catch(() => {});
      }

      return {
        kind: "account_upgrade",
        providerRef:
          u.accountNumber && u.status
            ? `upgrade:${u.accountNumber}:${u.status}`
            : `upgrade:unreadable:${createHash("sha256")
                .update(JSON.stringify(b ?? {}))
                .digest("hex")
                .slice(0, 32)}`,
        accountNumber: u.accountNumber,
        upgradeStatus: u.status,
        upgradeMessage: u.message,
        raw: b,
      };
    }

    if (event === "reversal") {
      const externalRef =
        str(b.transaction?.externalreference) ?? str(b.transaction?.externalReference);
      const narration = str(b.narration) ?? "";
      const refFromNarration = narration.includes("/")
        ? str(narration.slice(narration.lastIndexOf("/") + 1))
        : undefined;

      return {
        kind: "reversal",
        providerRef:
          externalRef ?? refFromNarration ?? str(b.orderref) ?? reversalFallbackRef(b),
        reversalOriginalRef: externalRef ?? refFromNarration ?? str(b.orderref),
        merchantRef: externalRef,
        accountNumber: str(b.accountnumber) ?? str(b.customer?.account?.number),
        amount: str(b.order?.amountpaid) ?? str(b.order?.amount) ?? str(b.amount),
        currency: str(b.order?.currency) ?? "NGN",
        senderName: str(b.customer?.account?.sendername),
        senderBank: str(b.sourcebank) ?? str(b.customer?.account?.senderbankname),
        merchant: str(b.merchant),
        narration,
        raw: b,
      };
    }

    if (event === "transfer") {
      const isLong = !!(b.transaction || b.order || b.customer);

      if (isLong) {
        const acct = b.customer?.account ?? {};
        const externalRef =
          str(b.transaction?.externalreference) ?? str(b.transaction?.externalReference);

        return {
          kind: "bank_credit",
          providerRef: externalRef ?? str(b.orderref) ?? unreferencedRef("psb:long", b),
          merchantRef: externalRef,
          accountNumber: str(b.accountnumber) ?? str(acct.number),
          amount: str(b.order?.amountpaid) ?? str(b.order?.amount) ?? str(b.amount),
          currency: str(b.order?.currency) ?? "NGN",
          senderName: str(acct.sendername),
          senderAccountNumber: str(acct.senderaccountnumber) ?? str(b.sourceaccount),
          senderBank: str(acct.senderbankname) ?? str(b.sourcebank) ?? str(acct.bank),
          merchant: str(b.merchant),
          narration: str(b.narration),
          raw: b,
        };
      }

      return {
        kind: "bank_credit",
        providerRef:
          str(b.nipsessionid) ??
          str(b.transactionref) ??
          str(b.orderref) ??
          unreferencedRef("psb:short", b),
        merchantRef: str(b.transactionref),
        accountNumber: str(b.accountnumbser) ?? str(b.accountnumber),
        amount: str(b.amount),
        currency: "NGN",
        senderName: str(b.sendername),
        senderAccountNumber: str(b.sourceaccount),
        senderBank: str(b.sourcebank),
        merchant: str(b.merchant),
        narration: str(b.narration),
        raw: b,
      };
    }

    const claimed =
      str(b.amount) ??
      str(b.order?.amountpaid) ??
      str(b.order?.amount) ??
      str(b.transaction?.amount);
    const claimedAmount = claimed === undefined ? NaN : Number(claimed);
    const mentionsMoney = Number.isFinite(claimedAmount) && claimedAmount > 0;

    if (mentionsMoney) {
      return {
        kind: "unrecognised",
        providerRef:
          str(b.nipsessionid) ??
          str(b.transactionref) ??
          str(b.orderref) ??
          str(b.orderSn) ??
          `unknown:${createHash("sha256").update(JSON.stringify(b ?? {})).digest("hex").slice(0, 32)}`,
        amount: claimed,
        accountNumber: str(b.accountnumber) ?? str(b.accountnumbser) ?? str(b.accountNumber),
        raw: b,
      };
    }

    const partialUpgrade = resolveUpgradeFields(b);
    if (partialUpgrade.partial) {
      const keys = Object.keys((b ?? {}) as Record<string, unknown>).join(", ");
      console.error(
        `[9PSB Webhook] Upgrade-shaped payload could not be read — acking so 9PSB stop ` +
          `retrying, but NO tier was changed. keys=[${keys}] ` +
          `account=${partialUpgrade.accountNumber ?? "?"} status=${partialUpgrade.status ?? "?"}`,
      );
      void logSecurityEvent("kyc_upgrade_webhook_unparsed", {
        severity: "high",
        endpoint: "webhook:9psb:account-upgrade",
        details:
          `9PSB posted a payload that looks like a §9b account-upgrade notification but could ` +
          `not be read: it carried ${partialUpgrade.accountNumber ? "an account number" : "no account number"} ` +
          `and ${partialUpgrade.status ? "a status" : "no status"}. Top-level keys were [${keys}]. ` +
          `Expected the confirmed shape {accountNumber, status, message}. NO tier was changed and ` +
          `no customer was promoted. The delivery was acked 200 so 9PSB do not retry a shape that ` +
          `will not parse on the tenth attempt either — this needs a person to compare the payload ` +
          `against docs/9psb-tier2-lifecycle.md §9b and widen resolveUpgradeFields, or ask 9PSB what ` +
          `changed. Until then every approval in this shape is being lost.`,
      }).catch(() => {});
    }

    return {
      kind: "ignored",
      providerRef:
        str(b.nipsessionid) ??
        str(b.orderref) ??
        `unknown:${createHash("sha256").update(JSON.stringify(b ?? {})).digest("hex").slice(0, 32)}`,
      raw: b,
    };
  }

  async confirm(evt: NormalizedInboundEvent): Promise<InboundConfirmation> {
    if (evt.kind === "account_upgrade") {
      if (!evt.accountNumber) return { confirmed: false, message: "no accountNumber" };
      const res = await psb.upgradeStatus(evt.accountNumber);
      const envelopeOk =
        String(res?.status ?? "").toUpperCase() === "SUCCESS" ||
        String(res?.responseCode ?? "") === "00";

      const reported =
        str((res as any)?.data?.upgradeStatus) ?? str((res as any)?.data?.message) ?? undefined;
      return {
        confirmed: envelopeOk,
        upgradeStatus: reported ?? evt.upgradeStatus,
        message: res?.message,
        raw: res,
      };
    }

    if (evt.kind === "reversal") {
      const originalRef = evt.reversalOriginalRef ?? evt.merchantRef;
      if (!originalRef) {
        return {
          confirmed: false,
          message:
            "reversal names no original payout reference, so it cannot be verified by TSQ",
        };
      }

      const transfers = await import("../psb-transfers");
      const tsq = await transfers.getDisbursementStatus(originalRef);

      if (tsq.status === "FAILED") {
        return {
          confirmed: true,
          message:
            `TSQ did not confirm success for payout ${originalRef} — treating as reversible ` +
            `(responseCode ${tsq.providerResponseCode || "none"}: ${tsq.providerMessage ?? "no message"})`,
          raw: tsq,
        };
      }

      if (tsq.status === "SUCCESS") {
        return {
          confirmed: false,
          message:
            `REFUSED: 9PSB's own TSQ reports payout ${originalRef} SUCCEEDED, so this reversal ` +
            `notification contradicts them. Nothing returned.`,
          raw: tsq,
        };
      }

      throw new Error(
        `TSQ for payout ${originalRef} is not terminal (${tsq.status}, responseCode ` +
          `${tsq.providerResponseCode || "none"}) — a reversal cannot be actioned on an ` +
          "indeterminate status.",
      );
    }

    if (!evt.accountNumber || !evt.providerRef) {
      return { confirmed: false, message: "missing accountNumber or sessionID for requery" };
    }

    const res = await psb.notificationRequery(evt.accountNumber, evt.providerRef);

    const status = String(res?.status ?? "").toUpperCase();
    const code = String(res?.responseCode ?? (res as any)?.data?.responseCode ?? "");
    const d: any = (res as any)?.data ?? {};
    const envelopeOk = code === "00" || status === "SUCCESS";

    const amount = str(d.amount) ?? str(d.amountpaid) ?? str(d.transactionAmount);

    const echoedSession =
      str(d.sessionId) ?? str(d.sessionID) ?? str(d.nipsessionid) ??
      str(d.transactionref) ?? str(d.externalreference) ?? str(d.externalReference);
    const echoedAccount =
      str(d.accountNumber) ?? str(d.accountnumber) ?? str(d.accountnumbser);

    if (echoedSession && evt.providerRef && echoedSession !== evt.providerRef) {
      return {
        confirmed: false,
        message: `requery describes session ${echoedSession}, not ${evt.providerRef}`,
        raw: res,
      };
    }
    if (echoedAccount && evt.accountNumber && echoedAccount !== evt.accountNumber) {
      return {
        confirmed: false,
        message: `requery describes account ${echoedAccount}, not ${evt.accountNumber}`,
        raw: res,
      };
    }
    if (envelopeOk && !amount) {
      return {
        confirmed: false,
        message: "requery returned a success envelope with no amount — cannot price this inflow",
        raw: res,
      };
    }

    return {
      confirmed: envelopeOk,
      amount,
      message: res?.message,
      raw: res,
    };
  }

  ack(): Record<string, unknown> {
    return {
      success: true,
      status: "success",
      code: "00",
      message: "Acknowledged",
    };
  }
}
