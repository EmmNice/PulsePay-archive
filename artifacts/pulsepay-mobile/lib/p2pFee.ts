/*
 * The PulsePay-to-PulsePay fee as the server quotes it (GET /api/pricing/fee-preview?type=pulsepay).
 * Admins configure the rule and the server applies it (api-server pricing.ts); the app never counts
 * transfers or computes a fee.
 */
export interface P2PQuoteResponse {
  transferType?: string;
  fee?: number;
  total?: number;
  feeType?: 'free_unlimited' | 'free_allowance' | 'after_allowance';
  freeRemaining?: number | null;
  summary?: string;
}

export interface P2PQuote {
  fee: number;
  total: number;
  summary: string | null;
}

/**
 * Normalise the quote. An older server ignores `type=pulsepay`, returns bank-transfer brackets and
 * charges nothing for a PulsePay transfer, so anything not marked `transferType: "pulsepay"` is free.
 */
export function readP2PQuote(response: P2PQuoteResponse | null | undefined, amount: number): P2PQuote {
  if (!response || response.transferType !== 'pulsepay') {
    return { fee: 0, total: amount, summary: null };
  }
  const fee = Number.isFinite(response.fee) && (response.fee as number) > 0 ? (response.fee as number) : 0;
  const total = Number.isFinite(response.total) ? (response.total as number) : amount + fee;
  return { fee, total, summary: response.summary?.trim() || null };
}

export function p2pQuotePath(amount: number): string {
  return `/api/pricing/fee-preview?type=pulsepay&amount=${encodeURIComponent(String(amount))}`;
}
