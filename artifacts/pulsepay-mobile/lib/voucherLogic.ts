/**
 * PulseGifts rules that can be tested — kept out of the screens on purpose.
 *
 * Every test in this app lives in `lib/__tests__` and may import pure modules only: React Native's
 * source is Flow-typed and cannot be parsed by the test transform, so anything that reaches
 * `react-native` or `expo-router` is untestable here. That is why the amount options, the validation,
 * the status copy and the code grouping live in this file rather than inside `gift-cards.tsx`.
 *
 * Nothing here imports anything.
 */

/** The customer-facing product name. Mirrors the server's `PULSEGIFTS_NAME`. */
export const PULSEGIFTS_NAME = 'PulseGifts';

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
  /** Postgres `numeric` arrives as a STRING. Never do arithmetic on these — hand them to formatNaira. */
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

/**
 * The amounts to offer for a product, and whether a free-typed figure is allowed.
 *
 * Two different products, two different shapes. A card with fixed `denominations` can only ever be
 * bought at those figures, so offering a keypad would invite a refusal. A card with a
 * `minValue`/`maxValue` range takes anything between them, so the chips are a convenience and the
 * keypad has to stay available — a customer who wants ₦7,500 must not be forced to ₦5,000.
 *
 * Suggestions for a range product are the round figures INSIDE the range, never clamped to its edges:
 * a chip that says ₦500 on a card whose minimum is ₦1,000 is a button that fails.
 */
const RANGE_SUGGESTIONS = [1000, 2000, 5000, 10_000, 20_000, 50_000];

export function amountOptionsFor(product: VoucherProduct): {
  options: number[];
  allowsCustomAmount: boolean;
  min: number | null;
  max: number | null;
} {
  const denominations = (product.denominations ?? [])
    .filter((d) => typeof d === 'number' && Number.isFinite(d) && d > 0)
    .sort((a, b) => a - b);

  const min = typeof product.minValue === 'number' && Number.isFinite(product.minValue) ? product.minValue : null;
  const max = typeof product.maxValue === 'number' && Number.isFinite(product.maxValue) ? product.maxValue : null;
  const hasRange = min !== null || max !== null;

  if (denominations.length && !hasRange) {
    // Fixed only. The keypad would offer amounts the provider rejects.
    return { options: denominations, allowsCustomAmount: false, min, max };
  }

  if (hasRange) {
    const inRange = (v: number) => (min === null || v >= min) && (max === null || v <= max);
    const suggested = [...new Set([...denominations, ...RANGE_SUGGESTIONS])].filter(inRange).sort((a, b) => a - b);
    return { options: suggested.slice(0, 6), allowsCustomAmount: true, min, max };
  }

  /*
   * Neither constraint declared. The server allows this through unverified and lets the provider be
   * the authority, so the client does the same: suggestions, and the keypad open.
   */
  return { options: RANGE_SUGGESTIONS, allowsCustomAmount: true, min, max };
}

/**
 * Would the provider accept this amount?
 *
 * Mirrors the server's `isAmountAllowedForProduct`, including its permissive union — an amount
 * matching EITHER the denominations or the range is allowed. It is a courtesy check, not the
 * authority: the server re-runs it before debiting, and a disagreement here can only ever produce a
 * clean refusal, never a bad charge.
 *
 * Deliberately permissive for the reason the server records: being too strict silently blocks a sale
 * the provider would have honoured, and from the customer's side nothing failed and nothing is logged.
 */
export function validateVoucherAmount(
  product: VoucherProduct,
  amount: number | null,
): { ok: boolean; message: string | null } {
  if (amount === null || !Number.isFinite(amount) || amount <= 0) {
    return { ok: false, message: 'Enter an amount.' };
  }

  const { options, allowsCustomAmount, min, max } = amountOptionsFor(product);

  if (!allowsCustomAmount) {
    return options.includes(amount)
      ? { ok: true, message: null }
      : { ok: false, message: 'Choose one of the available amounts for this card.' };
  }

  if (min !== null && amount < min) {
    return { ok: false, message: `The smallest amount for this card is ${formatPlainNaira(min)}.` };
  }
  if (max !== null && amount > max) {
    return { ok: false, message: `The largest amount for this card is ${formatPlainNaira(max)}.` };
  }
  return { ok: true, message: null };
}

/**
 * A naira figure for a SENTENCE, not for a money row.
 *
 * Whole-naira and no decimals, because "The smallest amount for this card is ₦1,000.00" reads like a
 * form error rather than a sentence. Money that represents a balance or a charge must still go through
 * `formatNaira`, which coerces the string Postgres sends and always shows kobo.
 */
export function formatPlainNaira(amount: number): string {
  return `₦${Math.round(amount).toLocaleString('en-NG')}`;
}

// ── Status copy ─────────────────────────────────────────────────────────────

/**
 * What the customer is told a voucher's state is.
 *
 * `pending` says "being prepared" rather than "failed" or "processing", because the customer's
 * question is whether they will get it. `failed` and `refunded` are deliberately different sentences:
 * one means the money is on its way back, the other means it is already back, and a customer checking
 * their balance needs to know which.
 */
export function voucherStatusLabel(status: string | null | undefined): {
  label: string;
  detail: string;
  tone: 'positive' | 'waiting' | 'negative';
} {
  switch ((status ?? '').toLowerCase()) {
    case 'issued':
      return { label: 'Ready', detail: 'Tap to see your code.', tone: 'positive' };
    case 'pending':
      return {
        label: 'Being prepared',
        detail: 'This usually takes a moment. We will let you know as soon as it is ready.',
        tone: 'waiting',
      };
    case 'refunded':
      return {
        label: 'Refunded',
        detail: 'This card could not be completed, and the money is back in your wallet.',
        tone: 'negative',
      };
    case 'failed':
      return {
        label: 'Not completed',
        detail: 'This card could not be completed. Your refund is on its way.',
        tone: 'negative',
      };
    default:
      return { label: 'Being prepared', detail: 'We are checking on this one.', tone: 'waiting' };
  }
}

/** Only an `issued` voucher has a code to show. */
export function canRevealVoucher(status: string | null | undefined): boolean {
  return (status ?? '').toLowerCase() === 'issued';
}

// ── The code itself ─────────────────────────────────────────────────────────

/**
 * Group a voucher code for READING, in fours, like a card number.
 *
 * Display only. Every copy-to-clipboard must use the ungrouped original, which is why the reveal row
 * takes a separate `copyValue` — a code pasted into a merchant's checkout with spaces in it is a code
 * that does not work, and the customer has no way to know why.
 */
export function groupVoucherCode(code: string | null | undefined): string {
  const raw = (code ?? '').replace(/\s+/g, '');
  if (!raw) return '';
  return raw.replace(/(.{4})/g, '$1 ').trim();
}

/**
 * Whether a balance is worth showing beside the face value.
 *
 * Only when the provider has actually told us one, and only when it differs from what the card was
 * worth. Showing "Balance ₦5,000" on an untouched ₦5,000 card is noise; showing a stale balance as if
 * it were live is worse, which is why the caller also renders when it was last checked.
 */
export function shouldShowBalance(order: VoucherOrderSummary): boolean {
  if (order.balance === null || order.balance === undefined || order.balance === '') return false;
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
 * The three cases are not three flavours of the same thing:
 *
 *   · `issued`   — done, and there is a code to go and look at.
 *   · `pending`  — the money is gone and the card is coming. This must NOT read as a failure, and it
 *                  must not offer a retry: retrying would be a second purchase.
 *   · `refunded` — nothing was bought. `refunded: false` is the one case where the customer is
 *                  genuinely short, so it says support has been alerted rather than pretending the
 *                  money is already back.
 *
 * The server's own `message` is preferred over anything composed here when it is present, for the
 * reason `purchaseOutcome.ts` gives: the receipt shows what the server recorded rather than what we
 * asked for.
 */
export function describeVoucherPurchase(res: VoucherPurchaseResponse | null | undefined): {
  outcome: 'issued' | 'pending' | 'refunded';
  title: string;
  message: string;
  canViewCode: boolean;
  celebrate: boolean;
} {
  const status = (res?.status ?? '').toLowerCase();

  if (status === 'issued') {
    return {
      outcome: 'issued',
      title: 'Gift card ready',
      message: res?.message || `Your ${PULSEGIFTS_NAME} card is ready.`,
      canViewCode: true,
      celebrate: true,
    };
  }

  if (status === 'refunded') {
    const refunded = res?.refunded !== false;
    return {
      outcome: 'refunded',
      title: refunded ? 'Not completed' : 'Needs our attention',
      message:
        res?.message ||
        (refunded
          ? 'We could not complete that gift card, and nothing has been charged to your wallet.'
          : 'We could not complete that gift card. The refund did not go through automatically and our team has been alerted — your money is not lost.'),
      canViewCode: false,
      celebrate: false,
    };
  }

  return {
    outcome: 'pending',
    title: 'Being prepared',
    message: res?.message || `Your ${PULSEGIFTS_NAME} card is being prepared. We will let you know as soon as it is ready.`,
    canViewCode: false,
    celebrate: false,
  };
}

/**
 * The idempotency middleware's 409 codes, and what each means to a customer.
 *
 * ## Why this is separate from `describeVoucherPurchase`
 *
 * A 409 from the purchase endpoint has TWO unrelated senses:
 *
 *   · The voucher route's own "we refunded you", which carries `status: "refunded"`.
 *   · The idempotency middleware's "you already sent this" — the double-tap case.
 *
 * Before this existed, the second fell through to the generic pending copy. That was the right OUTCOME
 * by accident — "being prepared" is not a lie — but it is the wrong thing to say, because these are the
 * replies whose whole purpose is to stop a customer paying twice, and the copy has to say so.
 *
 * `PAYMENT_OUTCOME_UNCONFIRMED` is the one that matters most: an earlier attempt died AFTER the money
 * moved, so a retry is refused deliberately. Telling that customer their card is simply on its way would
 * hide the fact that something needs checking.
 */
export const IDEMPOTENCY_CONFLICT_CODES: Record<string, { title: string; message: string }> = {
  REQUEST_IN_PROGRESS: {
    title: 'Already going through',
    message:
      'This purchase is already being processed. Give it a moment — it will appear in your gift cards. Please do not pay again.',
  },
  PAYMENT_OUTCOME_UNCONFIRMED: {
    title: 'We are confirming this',
    message:
      'We are checking whether an earlier attempt went through, so this one was not repeated. Your gift cards will show the result shortly. Nothing has been charged twice.',
  },
  DUPLICATE_TRANSACTION: {
    title: 'Already sent',
    message:
      'This looks like the same purchase you just made. We have not charged you twice — check your gift cards before trying again.',
  },
};

/** `null` means "not an idempotency conflict — read the body instead". */
export function describeIdempotencyConflict(
  code: string | null | undefined,
): { title: string; message: string } | null {
  if (!code) return null;
  return IDEMPOTENCY_CONFLICT_CODES[code] ?? null;
}

/**
 * Search across a catalogue.
 *
 * Matches the name, the categories and the store list, because a customer looking for a supermarket
 * gift card types "groceries" or the name of a branch as readily as the brand.
 */
export function filterVoucherProducts(products: VoucherProduct[], query: string): VoucherProduct[] {
  const q = query.trim().toLowerCase();
  if (!q) return products;
  return products.filter((p) => {
    const haystack = [p.name, ...(p.categories ?? []), ...(p.stores ?? [])].join(' ').toLowerCase();
    return haystack.includes(q);
  });
}
