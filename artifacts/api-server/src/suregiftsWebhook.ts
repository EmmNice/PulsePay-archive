/**
 * Inbound gift-card webhooks: verify the signature, then say what arrived.
 *
 * Separate from `suregifts.ts` because the direction of trust is reversed. That module makes
 * outbound calls where we authenticate ourselves to the provider; this one receives unauthenticated
 * bytes from the open internet that CLAIM to be from the provider. Mixing the two in one file
 * invites the mistake of reaching for the API secret key to check an inbound signature — it is a
 * different secret, and using it would reject every real delivery while looking correct in review.
 *
 * ## Why webhooks matter here at all
 *
 * A Download order can come back `PROCESSING` with no vouchers attached. Something has to notice
 * when it finishes. There are two mechanisms and they are not equivalent:
 *
 *   · Polling (`GET /v2/orders/{reference}`) is ours, works with no provider configuration, and is
 *     the only one that can be trusted to eventually run. It is also slow — a customer watches a
 *     spinner for as long as the sweep interval.
 *   · `ORDER_UPDATED` is pushed the moment the order reaches a terminal state, so it is what makes
 *     delivery feel immediate.
 *
 * The reconciler must not be replaced by the webhook. A webhook can be lost, delayed past its five
 * retries, or never configured at all, and a voucher that is never delivered because a notification
 * went missing is indistinguishable to the customer from theft. So: the webhook is an accelerator,
 * polling is the guarantee.
 *
 * ## What a forged webhook could do
 *
 * `ORDER_UPDATED` carries voucher codes and a terminal status. An unverified one lets an attacker
 * mark an order COMPLETED and hand themselves voucher codes of their choosing, or mark a real order
 * FAILED and trigger a refund on a voucher they keep. That is why an unverifiable delivery is
 * refused rather than parked: there is no safe way to half-trust it.
 */
import crypto from "crypto";

import { paymentConfig } from "./payment/config/PaymentConfig";

/**
 * The header the signature arrives in. Lowercase because Node lowercases inbound header names.
 *
 * The provider uses the same header for every event type, which is worth stating because their docs
 * say "based on the event type, extract the appropriate header" and then show one name — a reader
 * could reasonably go looking for a second.
 */
export const SUREGIFTS_SIGNATURE_HEADER = "signature";

export type SuregiftsWebhookType = "ORDER_UPDATED" | "VOUCHER_UPDATED";

/** `ORDER_UPDATED` — an order reached a terminal state. Vouchers ride along when there are any. */
export interface SuregiftsOrderUpdated {
  type: "ORDER_UPDATED";
  orderNumber: string | null;
  /** OUR reference. The only field that lets us find the transaction this belongs to. */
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

/** `VOUCHER_UPDATED` — a voucher's balance changed through redemption, reversal, split or merge. */
export interface SuregiftsVoucherUpdated {
  type: "VOUCHER_UPDATED";
  orderNumber: string | null;
  /** Masked by the provider, e.g. `SURE-****-****-ABCD`. Not a usable code and not a secret. */
  voucherCode: string | null;
  serialNumber: number | string | null;
  balance: number | null;
  email: string | null;
}

export type SuregiftsWebhookEvent = SuregiftsOrderUpdated | SuregiftsVoucherUpdated;

/**
 * Verify `HMAC-SHA-512(secret, rawBody)` against the `signature` header.
 *
 * ## The raw body is not optional
 *
 * The signature is computed over the bytes exactly as sent. `JSON.parse` followed by
 * `JSON.stringify` produces different bytes for the same document — key order, whitespace, and
 * number formatting (`500.00` becomes `500`) all change — so a re-serialised body NEVER matches.
 * This takes a `Buffer` first for that reason; `req.rawBody` is already captured globally by the
 * body parser in `app.ts`.
 *
 * ## Timing
 *
 * `crypto.timingSafeEqual` THROWS when the two buffers differ in length, so the length is compared
 * first and separately. That leak is harmless — the length of a SHA-512 hex digest is a constant 128
 * and public knowledge — whereas the thrown exception would become a 500 and, with the provider's
 * retry policy, an infinitely retried delivery.
 */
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

  /*
   * A header sent twice arrives as an array. Refused rather than resolved by taking the first: two
   * signatures is not a situation with a correct answer, and picking one is how a smuggled header
   * gets honoured.
   */
  if (Array.isArray(received)) {
    return { valid: false, reason: `Multiple '${SUREGIFTS_SIGNATURE_HEADER}' headers were sent` };
  }
  if (typeof received !== "string" || !received.trim()) {
    return { valid: false, reason: `Missing '${SUREGIFTS_SIGNATURE_HEADER}' header` };
  }

  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  const expected = crypto.createHmac("sha512", Buffer.from(key, "utf8")).update(body).digest("hex");

  // Their docs explicitly warn about case, so both sides are lowercased before comparison.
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

/**
 * Parse a verified body into a typed event, or `null` if it is not one we handle.
 *
 * Deliberately forgiving about extra fields and strict about the two that decide behaviour (`type`
 * and, for orders, `reference`). An event type we do not recognise returns `null` so the caller can
 * answer 200 and move on — a future event we ignore must not look like a failure, or the provider
 * will retry it five times.
 */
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

/**
 * A stable key for "this exact event", so a redelivery is a no-op.
 *
 * The provider retries up to five times with backoff and treats a timeout as a failure, so the same
 * event WILL sometimes arrive twice — including after we processed it successfully but answered too
 * slowly. Without a key, a duplicate `ORDER_UPDATED` re-runs whatever the handler does: a second
 * notification to the customer, or worse, a second refund.
 *
 * Built from the event's own contents (their documented recipe) rather than a delivery id, because
 * no delivery id is sent. Note the consequence: two genuinely distinct balance changes that leave a
 * voucher at the same balance collapse to one key. That is accepted — the alternative is no
 * idempotency at all — and it is why the handler must treat balance as a value to STORE rather than
 * an amount to apply.
 */
export function suregiftsWebhookIdempotencyKey(event: SuregiftsWebhookEvent): string {
  if (event.type === "ORDER_UPDATED") {
    return `suregifts:order:${event.orderNumber ?? event.reference ?? "unknown"}:${event.status ?? "unknown"}`;
  }
  return `suregifts:voucher:${event.serialNumber ?? "unknown"}:${event.balance ?? "unknown"}`;
}

/**
 * Terminal order statuses as the webhook reports them.
 *
 * `PROCESSING` is absent on purpose: the event only fires on a terminal state, so receiving it would
 * mean the provider changed behaviour, and that should surface as "unrecognised" rather than be
 * silently accepted.
 */
export const WEBHOOK_TERMINAL_STATUSES = [
  "COMPLETED",
  "PARTIALLY_COMPLETED",
  "CANCELED",
  "FAILED",
] as const;
