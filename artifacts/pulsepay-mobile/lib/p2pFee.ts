/*
 * The PulsePay-to-PulsePay fee, as the SERVER quotes it (GET /api/pricing/fee-preview?type=pulsepay).
 *
 * The rule — unlimited free, or N free a day and then a fee — is configured by admins and decided on
 * the server (api-server pricing.ts). The app only shows what it is told: it never counts transfers
 * or computes a fee.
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
 * Normalise the quote. A server that predates PulsePay pricing ignores `type=pulsepay` and answers
 * with the BANK-transfer brackets — which do not apply here, and such a server charges nothing for a
 * PulsePay transfer. So anything not marked `transferType: "pulsepay"` means free.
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
