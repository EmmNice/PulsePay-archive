import crypto from "crypto";

import { paymentConfig } from "./payment/config/PaymentConfig";

export const SUREGIFTS_SIGNATURE_HEADER = "signature";

export type SuregiftsWebhookType = "ORDER_UPDATED" | "VOUCHER_UPDATED";

export interface SuregiftsOrderUpdated {
  type: "ORDER_UPDATED";
  orderNumber: string | null;
  reference: string | null;
  status: string | null;
  vouchers: Array<{
    value: number | null;
    serial: number | string | null;
    code: string | null;
    pin: string | null;
    expiryDate: string | null;
    status: string | null;
  }>;
}

export interface SuregiftsVoucherUpdated {
  type: "VOUCHER_UPDATED";
  orderNumber: string | null;
  voucherCode: string | null;
  serialNumber: number | string | null;
  balance: number | null;
  email: string | null;
}

export type SuregiftsWebhookEvent = SuregiftsOrderUpdated | SuregiftsVoucherUpdated;

export function verifySuregiftsWebhookSignature(
  rawBody: Buffer | string | undefined | null,
  received: string | string[] | undefined | null,
  secret?: string,
): { valid: boolean; reason: string } {
  const key = secret ?? paymentConfig.suregifts.webhookSecret;
  if (!key) {
    return {
      valid: false,
      reason:
        "SUREGIFTS_WEBHOOK_SECRET is not configured, so this delivery cannot be verified. Refused " +
        "rather than trusted: an unverified ORDER_UPDATED can mark an order issued or trigger a refund.",
    };
  }

  if (rawBody === undefined || rawBody === null) {
    return {
      valid: false,
      reason:
        "No raw request body was captured, so the signature cannot be recomputed. A re-serialised " +
        "body never matches — the byte sequence must be the one that arrived.",
    };
  }

  if (Array.isArray(received)) {
    return { valid: false, reason: `Multiple '${SUREGIFTS_SIGNATURE_HEADER}' headers were sent` };
  }
  if (typeof received !== "string" || !received.trim()) {
    return { valid: false, reason: `Missing '${SUREGIFTS_SIGNATURE_HEADER}' header` };
  }

  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  const expected = crypto.createHmac("sha512", Buffer.from(key, "utf8")).update(body).digest("hex");

  const got = received.trim().toLowerCase();
  const want = expected.toLowerCase();

  if (got.length !== want.length) {
    return { valid: false, reason: "Signature length mismatch" };
  }
  if (!crypto.timingSafeEqual(Buffer.from(got, "utf8"), Buffer.from(want, "utf8"))) {
    return { valid: false, reason: "Signature mismatch" };
  }
  return { valid: true, reason: "Signature verified" };
}

export function parseSuregiftsWebhook(rawBody: Buffer | string): SuregiftsWebhookEvent | null {
  let parsed: any;
  try {
    parsed = JSON.parse(typeof rawBody === "string" ? rawBody : rawBody.toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const type = typeof parsed.type === "string" ? parsed.type.trim().toUpperCase() : "";
  const data = parsed.data && typeof parsed.data === "object" ? parsed.data : {};
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

  if (type === "ORDER_UPDATED") {
    const rawVouchers = Array.isArray(data.vouchers) ? data.vouchers : [];
    return {
      type: "ORDER_UPDATED",
      orderNumber: str(data.orderNumber),
      reference: str(data.reference),
      status: str(data.status) ? String(data.status).trim().toUpperCase() : null,
      vouchers: rawVouchers.map((v: any) => ({
        value: num(v?.value),
        serial: typeof v?.serial === "number" || typeof v?.serial === "string" ? v.serial : null,
        code: str(v?.code),
        pin: str(v?.pin),
        expiryDate: str(v?.expiryDate),
        status: str(v?.status),
      })),
    };
  }

  if (type === "VOUCHER_UPDATED") {
    return {
      type: "VOUCHER_UPDATED",
      orderNumber: str(data.orderNumber),
      voucherCode: str(data.voucherCode),
      serialNumber:
        typeof data.serialNumber === "number" || typeof data.serialNumber === "string"
          ? data.serialNumber
          : null,
      balance: num(data.balance),
      email: str(data.email),
    };
  }

  return null;
}

export function suregiftsWebhookIdempotencyKey(event: SuregiftsWebhookEvent): string {
  if (event.type === "ORDER_UPDATED") {
    return `suregifts:order:${event.orderNumber ?? event.reference ?? "unknown"}:${event.status ?? "unknown"}`;
  }
  return `suregifts:voucher:${event.serialNumber ?? "unknown"}:${event.balance ?? "unknown"}`;
}

export const WEBHOOK_TERMINAL_STATUSES = [
  "COMPLETED",
  "PARTIALLY_COMPLETED",
  "CANCELED",
  "FAILED",
] as const;
