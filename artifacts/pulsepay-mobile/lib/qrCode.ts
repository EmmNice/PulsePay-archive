/**
 * QR acceptance logic, kept out of the screens so it can be tested.
 *
 * Everything here is pure. No react-native imports — this file is reachable from
 * vitest, which is the whole point: the decisions that matter (is this thing even
 * a payment code, can this person be paid, what does this amount mean) are the
 * ones worth pinning, and they are invisible inside a component tree.
 */

/** What the server reports about a customer's readiness to accept QR payments. */
export interface QrEligibility {
  businessApproved: boolean;
  hasTin: boolean;
  hasSettlementAccount: boolean;
  canRegister: boolean;
}

export interface QrCodeSummary {
  id: number;
  subMerchantNo: string;
  reference: string;
  type: string;
  codeUrl: string;
  amount: number | null;
  orderSn: string | null;
  label: string | null;
  status: string;
  createdAt?: string;
}

/**
 * The EMVCo payload format indicator.
 *
 * Every EMVCo merchant-presented QR starts with tag "00", length "02", value
 * "01" — literally the characters "000201". 9PSB's own sample codes do, and the
 * spec requires it to be the first data object.
 */
const EMVCO_PREFIX = '000201';

/**
 * Does this scanned string even claim to be a payment code?
 *
 * Checked on the device BEFORE asking the server to decode it, for two reasons.
 * A camera will happily read the wifi sticker next to the till, and a URL QR
 * would otherwise cost a network round trip and a slice of the account-lookup
 * rate limit to be told what we could already see. More importantly the customer
 * gets an instant, specific answer instead of a spinner followed by a vague
 * failure.
 *
 * Deliberately a prefix and length check only. Validating the CRC or parsing the
 * TLV tree here would be reimplementing the decoder that `qr/properties` already
 * is, and a second implementation that disagreed with 9PSB's would reject codes
 * that actually work.
 */
export function isLikelyPaymentQr(raw: string | null | undefined): boolean {
  const value = String(raw ?? '').trim();
  if (value.length < 20) return false;
  return value.startsWith(EMVCO_PREFIX);
}

/**
 * The one thing blocking this customer from accepting QR payments, or null.
 *
 * Returns a SINGLE next step rather than a list, because the steps are strictly
 * ordered — there is no point telling somebody to chase a missing TIN when they
 * have not been approved as a business yet. Ordered by what has to happen first.
 */
export function qrBlocker(
  e: QrEligibility,
): { code: string; title: string; detail: string; action: 'kyb' | 'support' | 'wait' } | null {
  if (!e.businessApproved) {
    return {
      code: 'KYB_REQUIRED',
      title: 'Verify your business first',
      detail:
        'QR payments are for registered businesses. Once your business verification is approved you can create your payment code.',
      action: 'kyb',
    };
  }
  if (!e.hasTin) {
    return {
      code: 'TIN_REQUIRED',
      title: 'We need your TIN',
      detail:
        'Your business verification has no Tax Identification Number on file, and your bank requires one to issue a payment code.',
      action: 'support',
    };
  }
  if (!e.hasSettlementAccount) {
    return {
      code: 'SETTLEMENT_ACCOUNT_MISSING',
      title: 'Your account is still being set up',
      detail: 'Payments need somewhere to land. This usually finishes within a few minutes.',
      action: 'wait',
    };
  }
  return null;
}

/**
 * How to describe a code in a list.
 *
 * `amount === null` is "the payer types the amount", which is a genuinely
 * different product from a code that asks for a set figure — so it gets its own
 * words rather than a formatted zero. A screen that printed ₦0.00 here would be
 * telling the customer their code asks for nothing.
 */
export function describeQrCode(code: QrCodeSummary): {
  title: string;
  subtitle: string;
  isRequest: boolean;
} {
  const isRequest = code.type === 'DYNAMIC';
  const title = code.label?.trim() || (isRequest ? 'Payment request' : 'Payment code');
  const subtitle =
    code.amount === null
      ? 'Customer enters the amount'
      : `Asks for ${formatQrAmount(code.amount)}`;
  return { title, subtitle, isRequest };
}

/**
 * Naira for QR surfaces.
 *
 * Local rather than reusing `formatNaira` because this module must stay free of
 * react-native imports to remain testable, and because null here means "no
 * amount set" — a distinction `formatNaira` has no reason to know about.
 */
export function formatQrAmount(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—';
  return `₦${amount.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** What the server said about a scanned code. */
export interface QrDecodeResult {
  payable: 'internal' | 'unsupported';
  reason?: string;
  codeId?: number;
  merchantName?: string;
  payeeName?: string;
  amount?: number | null;
  type?: string;
  orderSn?: string | null;
  message?: string;
}

/**
 * Turn a decode response into what the scan screen should show and offer.
 *
 * The honest part is `canPay: false` for a valid code we cannot settle. 9PSB
 * expose no endpoint that pays an arbitrary NIBSS QR, so a scanned third-party
 * merchant code is readable but not payable. Saying so plainly beats a Pay button
 * that fails, and beats pretending the code was invalid when it was not — the
 * customer would go and complain to the merchant about a working code.
 */
export function interpretDecode(result: QrDecodeResult): {
  canPay: boolean;
  heading: string;
  body: string;
  amount: number | null;
  amountIsFixed: boolean;
} {
  if (result.payable === 'internal') {
    const who = result.payeeName?.trim() || result.merchantName?.trim() || 'this PulsePay merchant';
    const amount = result.amount ?? null;
    return {
      canPay: true,
      heading: who,
      body:
        amount === null
          ? 'Enter how much you want to pay.'
          : `Requesting ${formatQrAmount(amount)}.`,
      amount,
      amountIsFixed: amount !== null,
    };
  }

  if (result.reason === 'disabled') {
    return {
      canPay: false,
      heading: 'This code is switched off',
      body: 'The business that owns this code has disabled it. Ask them for a new one.',
      amount: null,
      amountIsFixed: false,
    };
  }

  return {
    canPay: false,
    heading: result.merchantName?.trim() || 'Not supported yet',
    body:
      result.message?.trim() ||
      'This is a valid payment code, but PulsePay cannot pay this merchant yet.',
    amount: result.amount ?? null,
    amountIsFixed: false,
  };
}
