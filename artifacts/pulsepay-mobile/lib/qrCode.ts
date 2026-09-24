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

const EMVCO_PREFIX = '000201';

export function isLikelyPaymentQr(raw: string | null | undefined): boolean {
  const value = String(raw ?? '').trim();
  if (value.length < 20) return false;
  return value.startsWith(EMVCO_PREFIX);
}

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

export function formatQrAmount(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—';
  return `₦${amount.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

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
