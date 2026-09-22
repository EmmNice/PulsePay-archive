/**
 * PulseGifts rules for the web client.
 *
 * ## Why this duplicates `pulsepay-mobile/lib/voucherLogic.ts`
 *
 * Deliberately, and with a test that keeps the two honest. The two apps are separate packages with no
 * shared import path for pure logic — the same reason `WebauthnScope` here restates
 * `TxnBiometricScope` there rather than importing it. Copying is the lesser evil; the risk it creates is
 * DRIFT, so `giftCardsParity.test.ts` compares the exported surface of the two modules and fails when
 * one gains a rule the other lacks.
 *
 * What must NOT live here is anything that decides money. The amount check below is a courtesy that can
 * only ever produce a clean refusal — the server re-validates the product, the currency and the
 * denomination before it debits, and its answer is the only one that counts.
 */

/** The customer-facing product name. Mirrors the server's `PULSEGIFTS_NAME`. */
export const PULSEGIFTS_NAME = "PulseGifts";

/** One catalogue entry, as `GET /api/vouchers/catalogue` returns it. */
export interface VoucherProduct {
  code: string;
  name: string;
  description?: string | null;
  imageUrl?: string | null;
  currency?: string | null;
  minValue?: number | null;
  maxValue?: number | null;
  denominations?: number[] | null;
  categories?: string[] | null;
  stores?: string[] | null;
}

/** One purchased voucher, as `GET /api/vouchers` returns it. Never carries the code. */
export interface VoucherOrderSummary {
  id: number;
  productName?: string | null;
  productCode?: string | null;
  /** Postgres `numeric` serialises to a STRING. Hand these to `formatNaira`, never to arithmetic. */
  faceValue?: string | number | null;
  amountPaid?: string | number | null;
  balance?: string | number | null;
  balanceUpdatedAt?: string | null;
  status?: string | null;
  voucherSerial?: string | null;
  expiresAt?: string | null;
  revealedAt?: string | null;
  createdAt?: string | null;
}

// ── The amount picker ───────────────────────────────────────────────────────

const RANGE_SUGGESTIONS = [1000, 2000, 5000, 10_000, 20_000, 50_000];

/**
 * The amounts to offer, and whether a typed figure is allowed.
 *
 * A product with fixed `denominations` can only be bought at those figures, so a free-entry field would
 * be one whose every unusual value the provider rejects. A product with a `minValue`/`maxValue` range
 * takes anything between them, so the chips are a shortcut and the field must stay — a customer who
 * wants ₦7,500 must not be pushed to ₦5,000 by the UI.
 *
 * Suggestions are FILTERED by the range, never clamped to it: a ₦500 chip on a card whose minimum is
 * ₦1,000 is a button that always fails.
 */
export function amountOptionsFor(product: VoucherProduct): {
  options: number[];
  allowsCustomAmount: boolean;
  min: number | null;
  max: number | null;
} {
  const denominations = (product.denominations ?? [])
    .filter((d) => typeof d === "number" && Number.isFinite(d) && d > 0)
    .sort((a, b) => a - b);

  const min = typeof product.minValue === "number" && Number.isFinite(product.minValue) ? product.minValue : null;
  const max = typeof product.maxValue === "number" && Number.isFinite(product.maxValue) ? product.maxValue : null;
  const hasRange = min !== null || max !== null;

  if (denominations.length && !hasRange) {
    return { options: denominations, allowsCustomAmount: false, min, max };
  }

  if (hasRange) {
    const inRange = (v: number) => (min === null || v >= min) && (max === null || v <= max);
    const suggested = [...new Set([...denominations, ...RANGE_SUGGESTIONS])].filter(inRange).sort((a, b) => a - b);
    return { options: suggested.slice(0, 6), allowsCustomAmount: true, min, max };
  }

  // No constraints declared. The server lets these through unverified; the client matches.
  return { options: RANGE_SUGGESTIONS, allowsCustomAmount: true, min, max };
}

/**
 * A naira figure for a SENTENCE.
 *
 * Whole naira, no kobo, because "The smallest amount for this card is ₦1,000.00" reads like a form
 * error rather than a sentence. Anything that represents a balance or a charge goes through
 * `formatNaira` from `lib/format`, which shows kobo by default for the documented reason — a customer
 * reading "₦1,000" cannot tell it from "₦1,000.40".
 */
export function formatPlainNaira(amount: number): string {
  return `\u20A6${Math.round(amount).toLocaleString("en-NG")}`;
}

/**
 * Would the provider accept this amount? A courtesy check, erring towards ALLOWING.
 *
 * Mirrors the server's permissive union. The asymmetry is the reason: too permissive ends in an
 * automatic refund, while too strict silently blocks a sale the provider would have honoured — and from
 * our side nothing failed, so nothing is logged and nobody finds out.
 */
export function validateVoucherAmount(
  product: VoucherProduct,
  amount: number | null,
): { ok: boolean; message: string | null } {
  if (amount === null || !Number.isFinite(amount) || amount <= 0) {
    return { ok: false, message: "Enter an amount." };
  }

  const { options, allowsCustomAmount, min, max } = amountOptionsFor(product);

  if (!allowsCustomAmount) {
    return options.includes(amount)
      ? { ok: true, message: null }
      : { ok: false, message: "Choose one of the available amounts for this card." };
  }

  if (min !== null && amount < min) {
    return { ok: false, message: `The smallest amount for this card is ${formatPlainNaira(min)}.` };
  }
  if (max !== null && amount > max) {
    return { ok: false, message: `The largest amount for this card is ${formatPlainNaira(max)}.` };
  }
  return { ok: true, message: null };
}

// ── Status copy ─────────────────────────────────────────────────────────────

/**
 * What the customer is told a voucher's state is.
 *
 * `pending` says "being prepared" rather than "processing" or "failed", because the question a customer
 * is actually asking is whether they will get it. `failed` and `refunded` are different sentences on
 * purpose: one means the money is on its way back, the other means it is already back, and somebody
 * checking their balance needs to know which.
 */
export function voucherStatusLabel(status: string | null | undefined): {
  label: string;
  detail: string;
  tone: "positive" | "waiting" | "negative";
} {
  switch ((status ?? "").toLowerCase()) {
    case "issued":
      return { label: "Ready", detail: "Open it to see your code.", tone: "positive" };
    case "pending":
      return {
        label: "Being prepared",
        detail: "This usually takes a moment. We will let you know as soon as it is ready.",
        tone: "waiting",
      };
    case "refunded":
      return {
        label: "Refunded",
        detail: "This card could not be completed, and the money is back in your wallet.",
        tone: "negative",
      };
    case "failed":
      return {
        label: "Not completed",
        detail: "This card could not be completed. Your refund is on its way.",
        tone: "negative",
      };
    default:
      /*
       * An unknown status is WAITING, never an error. The server owns this vocabulary and may add to
       * it, and "your gift card failed" for a state we simply do not recognise is a lie in the
       * alarming direction.
       */
      return { label: "Being prepared", detail: "We are checking on this one.", tone: "waiting" };
  }
}

/** Only an `issued` voucher has a code to show. */
export function canRevealVoucher(status: string | null | undefined): boolean {
  return (status ?? "").toLowerCase() === "issued";
}

// ── The code itself ─────────────────────────────────────────────────────────

/**
 * Group a voucher code in fours, for READING.
 *
 * Display only. Copy-to-clipboard must always use the ungrouped original: a code pasted into a
 * merchant's checkout with spaces in it does not work, and the customer has no way to know why.
 */
export function groupVoucherCode(code: string | null | undefined): string {
  const raw = (code ?? "").replace(/\s+/g, "");
  if (!raw) return "";
  return raw.replace(/(.{4})/g, "$1 ").trim();
}

/**
 * Whether the remaining balance is worth showing beside the face value.
 *
 * Only when the provider has told us one AND it differs from what the card was worth. "Balance ₦5,000"
 * on an untouched ₦5,000 card is noise; a stale figure presented as live is worse, which is why the
 * caller also renders when it was last checked.
 */
export function shouldShowBalance(order: VoucherOrderSummary): boolean {
  if (order.balance === null || order.balance === undefined || order.balance === "") return false;
  const balance = Number(order.balance);
  const face = Number(order.faceValue ?? NaN);
  if (!Number.isFinite(balance)) return false;
  if (!Number.isFinite(face)) return true;
  return balance !== face;
}

// ── The purchase response ───────────────────────────────────────────────────

export interface VoucherPurchaseResponse {
  status?: string | null;
  orderId?: number | null;
  transactionId?: number | null;
  product?: string | null;
  amount?: string | number | null;
  refunded?: boolean | null;
  message?: string | null;
}

/**
 * Turn a purchase reply into what the screen shows.
 *
 * Three outcomes, not three flavours of one:
 *
 *   · `issued`   — done, and there is a code to look at.
 *   · `pending`  — the money has gone and the card is coming. Must NOT read as a failure, and must not
 *                  offer a retry: retrying is a second purchase.
 *   · `refunded` — nothing was bought. `refunded: false` is the only case where the customer is
 *                  genuinely short, so it says support has been alerted rather than claiming the money
 *                  is already back.
 *
 * An unrecognised status is PENDING, never issued: defaulting the other way would send somebody to a
 * reveal for a code that does not exist. That also makes this safe for a 409 raised by the idempotency
 * middleware rather than by the voucher route — see `describeIdempotencyConflict`.
 */
export function describeVoucherPurchase(res: VoucherPurchaseResponse | null | undefined): {
  outcome: "issued" | "pending" | "refunded";
  title: string;
  message: string;
  canViewCode: boolean;
} {
  const status = (res?.status ?? "").toLowerCase();

  if (status === "issued") {
    return {
      outcome: "issued",
      title: "Gift card ready",
      message: res?.message || `Your ${PULSEGIFTS_NAME} card is ready.`,
      canViewCode: true,
    };
  }

  if (status === "refunded") {
    const refunded = res?.refunded !== false;
    return {
      outcome: "refunded",
      title: refunded ? "Not completed" : "Needs our attention",
      message:
        res?.message ||
        (refunded
          ? "We could not complete that gift card, and nothing has been charged to your wallet."
          : "We could not complete that gift card. The refund did not go through automatically and our team has been alerted — your money is not lost."),
      canViewCode: false,
    };
  }

  return {
    outcome: "pending",
    title: "Being prepared",
    message:
      res?.message || `Your ${PULSEGIFTS_NAME} card is being prepared. We will let you know as soon as it is ready.`,
    canViewCode: false,
  };
}

/**
 * Codes the idempotency middleware raises on a 409, and what they mean for a customer.
 *
 * ## Why this is its own function
 *
 * A 409 from this endpoint has TWO unrelated senses, and they were previously distinguished only by
 * falling through to a default:
 *
 *   · The voucher route's own "we refunded you", which carries `status: "refunded"`.
 *   · The idempotency middleware's "you already sent this" — `in_progress` while the first attempt is
 *     still running, or `indeterminate` when a previous attempt died after the money moved.
 *
 * The second is the double-tap case, and the right answer is never "try again". A purchase has already
 * been accepted, so the customer must be pointed at the order that exists rather than encouraged to
 * create a second one. Returning `null` here means "not an idempotency conflict — read the body".
 */
export const IDEMPOTENCY_CONFLICT_CODES = {
  /** `IDEMPOTENCY_CONFLICT` — the first attempt is still running. */
  REQUEST_IN_PROGRESS: {
    title: "Already going through",
    message:
      "This purchase is already being processed. Give it a moment — it will appear in your gift cards. " +
      "Please do not pay again.",
  },
  /** `IDEMPOTENCY_INDETERMINATE` — an earlier attempt died after the money moved. */
  PAYMENT_OUTCOME_UNCONFIRMED: {
    title: "We are confirming this",
    message:
      "We are checking whether an earlier attempt went through, so this one was not repeated. Your gift " +
      "cards will show the result shortly. Nothing has been charged twice.",
  },
  /** `IDEMPOTENCY_DERIVED_DUPLICATE` — the same request again, with no client-supplied key. */
  DUPLICATE_TRANSACTION: {
    title: "Already sent",
    message:
      "This looks like the same purchase you just made. We have not charged you twice — check your gift " +
      "cards before trying again.",
  },
} as const;

export function describeIdempotencyConflict(code: string | null | undefined): {
  title: string;
  message: string;
} | null {
  /*
   * Matched on the EXACT codes the middleware emits, listed above.
   *
   * A substring heuristic was the first attempt and it was wrong: the middleware's indeterminate code is
   * `PAYMENT_OUTCOME_UNCONFIRMED`, which contains neither "indeterminate" nor "unconfirmed" in the form
   * a naive check looked for — so the case that matters most, a previous attempt that died AFTER the
   * money moved, would have fallen through to the generic pending copy and told the customer their card
   * was simply on its way.
   */
  if (!code) return null;
  return IDEMPOTENCY_CONFLICT_CODES[code as keyof typeof IDEMPOTENCY_CONFLICT_CODES] ?? null;
}

/**
 * Search across a catalogue.
 *
 * Matches name, categories and stores, because somebody hunting a supermarket card types "groceries" or
 * the name of a branch as readily as the brand.
 */
export function filterVoucherProducts(products: VoucherProduct[], query: string): VoucherProduct[] {
  const q = query.trim().toLowerCase();
  if (!q) return products;
  return products.filter((p) => {
    const haystack = [p.name, ...(p.categories ?? []), ...(p.stores ?? [])].join(" ").toLowerCase();
    return haystack.includes(q);
  });
}
