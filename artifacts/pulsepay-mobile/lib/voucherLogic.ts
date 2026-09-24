export const PULSEGIFTS_NAME = 'PulseGifts';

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

export interface VoucherOrderSummary {
  id: number;
  productName?: string | null;
  productCode?: string | null;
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
    return { options: denominations, allowsCustomAmount: false, min, max };
  }

  if (hasRange) {
    const inRange = (v: number) => (min === null || v >= min) && (max === null || v <= max);
    const suggested = [...new Set([...denominations, ...RANGE_SUGGESTIONS])].filter(inRange).sort((a, b) => a - b);
    return { options: suggested.slice(0, 6), allowsCustomAmount: true, min, max };
  }

  return { options: RANGE_SUGGESTIONS, allowsCustomAmount: true, min, max };
}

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

export function formatPlainNaira(amount: number): string {
  return `₦${Math.round(amount).toLocaleString('en-NG')}`;
}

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

export function canRevealVoucher(status: string | null | undefined): boolean {
  return (status ?? '').toLowerCase() === 'issued';
}

export function groupVoucherCode(code: string | null | undefined): string {
  const raw = (code ?? '').replace(/\s+/g, '');
  if (!raw) return '';
  return raw.replace(/(.{4})/g, '$1 ').trim();
}

export function shouldShowBalance(order: VoucherOrderSummary): boolean {
  if (order.balance === null || order.balance === undefined || order.balance === '') return false;
  const balance = Number(order.balance);
  const face = Number(order.faceValue ?? NaN);
  if (!Number.isFinite(balance)) return false;
  if (!Number.isFinite(face)) return true;
  return balance !== face;
}

export interface VoucherPurchaseResponse {
  status?: string | null;
  orderId?: number | null;
  transactionId?: number | null;
  product?: string | null;
  amount?: string | number | null;
  refunded?: boolean | null;
  message?: string | null;
}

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

export function describeIdempotencyConflict(
  code: string | null | undefined,
): { title: string; message: string } | null {
  if (!code) return null;
  return IDEMPOTENCY_CONFLICT_CODES[code] ?? null;
}

export function filterVoucherProducts(products: VoucherProduct[], query: string): VoucherProduct[] {
  const q = query.trim().toLowerCase();
  if (!q) return products;
  return products.filter((p) => {
    const haystack = [p.name, ...(p.categories ?? []), ...(p.stores ?? [])].join(' ').toLowerCase();
    return haystack.includes(q);
  });
}
