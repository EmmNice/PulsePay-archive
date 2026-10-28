export interface CardTransactionMerchant {
  key: string;
  label: string;
  logoUrl: string | null;
  logoUrlDark: string | null;
  mark: string | null;
  bg: string | null;
  fg: string | null;
}

export interface CardTransaction {
  id: number;
  amount: string;
  currency: string;
  type: string;
  status: string;
  description: string | null;
  displayLabel?: string | null;
  merchantName?: string | null;
  merchantCity?: string | null;
  merchantCountry?: string | null;
  merchant?: CardTransactionMerchant | null;
  createdAt: string | null;

  providerReference?: string | null;
  providerTransactionId?: string | null;
  providerRef?: string | null;
  providerName?: string | null;
  merchantMcc?: string | null;
  isRecurring?: boolean | null;
}

export { LOGO_REQUEST_HEADERS } from './billerLogos';

export type CardNetwork = 'VISA' | 'MASTERCARD' | 'VERVE';

/** The card network from `card.cardType`, or null when it is not one we draw. */
export function cardNetworkOf(cardType: string | null | undefined): CardNetwork | null {
  const s = String(cardType ?? '').trim().toUpperCase();
  return s === 'VISA' || s === 'MASTERCARD' || s === 'VERVE' ? s : null;
}

/**
 * A recurring card merchant (`GET /api/subscriptions/card-merchants`) in the shape `MerchantMark`
 * draws, so subscriptions and card transactions show the same logo.
 */
export function merchantFromSummary(s: { merchantKey: string; label: string; logoUrl: string | null }): CardTransactionMerchant {
  return { key: s.merchantKey, label: s.label, logoUrl: s.logoUrl, logoUrlDark: null, mark: null, bg: null, fg: null };
}

export function merchantLogoUrl(
  merchant: CardTransactionMerchant | null | undefined,
  theme: 'light' | 'dark' = 'light',
): string | null {
  if (!merchant) return null;
  const preferred = theme === 'dark' ? merchant.logoUrlDark : merchant.logoUrl;
  const url = (preferred ?? merchant.logoUrl ?? '').trim();
  if (!url) return null;

  if (!url.startsWith('https://')) return null;
  return url;
}

const NEUTRAL_TILE = { bg: '#44506B', fg: '#FFFFFF' } as const;

export function merchantTile(merchant: CardTransactionMerchant | null | undefined): {
  bg: string;
  fg: string;
} {
  const bg = merchant?.bg?.trim();
  const fg = merchant?.fg?.trim();
  return {
    bg: bg && bg.startsWith('#') ? bg : NEUTRAL_TILE.bg,
    fg: fg && fg.startsWith('#') ? fg : NEUTRAL_TILE.fg,
  };
}

export function transactionTitle(tx: CardTransaction): string {
  const merchantLabel = tx.merchant?.label?.trim();
  if (merchantLabel) return merchantLabel;

  const own = ownOperationLabel(tx);
  if (own) return own.title;

  const display = tx.displayLabel?.trim();
  if (display) return display;

  const description = tx.description?.trim();
  if (description) return description;

  return 'Card transaction';
}

export interface OwnOperation {
  title: string;
  icon: 'arrow-down-left' | 'arrow-up-right' | 'credit-card' | 'percent' | 'rotate-ccw';
}

const OWN_OPERATIONS: ReadonlyArray<{ match: RegExp; title: string; icon: OwnOperation['icon'] }> = [
  { match: /^refund\b/i, title: 'Refund to card', icon: 'rotate-ccw' },
  { match: /^refund\s+of\s+tx\s+#\d+\s+to\s+card\b/i, title: 'Refund to card', icon: 'rotate-ccw' },
  { match: /^reversal\b/i, title: 'Reversal', icon: 'rotate-ccw' },
  { match: /^\(?\s*funding\s*\)?$/i, title: 'Card Top-Up', icon: 'arrow-down-left' },
  { match: /^fund(ing)?\b.*card/i, title: 'Card Top-Up', icon: 'arrow-down-left' },
  { match: /^fund\s+from\b/i, title: 'Card Top-Up', icon: 'arrow-down-left' },
  { match: /^card\s+fund(ing|ed)/i, title: 'Card Top-Up', icon: 'arrow-down-left' },
  { match: /^card\s+top[ -]?up$/i, title: 'Card Top-Up', icon: 'arrow-down-left' },
  { match: /^withdraw(al)?\b.*wallet/i, title: 'Wallet Withdrawal', icon: 'arrow-up-right' },
  { match: /^wallet\s+withdrawal$/i, title: 'Wallet Withdrawal', icon: 'arrow-up-right' },
  { match: /^\(?\s*withdraw\s*\)?$/i, title: 'Wallet Withdrawal', icon: 'arrow-up-right' },
  { match: /^card\s+withdraw(al)?/i, title: 'Wallet Withdrawal', icon: 'arrow-up-right' },
  { match: /issuance\s+fee/i, title: 'Card issuance fee', icon: 'credit-card' },
  { match: /maintenance\s+fee/i, title: 'Card maintenance fee', icon: 'percent' },
  { match: /(failed|declined)\s+.*fee/i, title: 'Declined transaction fee', icon: 'percent' },
  { match: /fx|exchange\s+rate|spread/i, title: 'Currency conversion', icon: 'percent' },
];

export function ownOperationLabel(tx: CardTransaction): OwnOperation | null {
  if (tx.merchant?.label?.trim()) return null;

  const candidates = [tx.displayLabel, tx.description]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  if (candidates.length === 0) return null;

  for (const candidate of OWN_OPERATIONS) {
    if (candidates.some((value) => candidate.match.test(value))) {
      return { title: candidate.title, icon: candidate.icon };
    }
  }
  return null;
}

export function initialsFor(title: string): string {
  const words = String(title ?? '')
    .trim()
    .split(/\s+/)
    .filter((w) => /[a-z0-9]/i.test(w));

  if (words.length === 0) return '?';
  if (words.length === 1) {
    return (words[0].replace(/[^a-z0-9]/gi, '').slice(0, 2) || '?').toUpperCase();
  }
  return (
    words
      .slice(0, 2)
      .map((w) => w.replace(/[^a-z0-9]/gi, '').charAt(0))
      .filter(Boolean)
      .join('') || '?'
  ).toUpperCase();
}

export function merchantLocation(tx: CardTransaction): string | null {
  const parts = [tx.merchantCity?.trim(), tx.merchantCountry?.trim()].filter(
    (p): p is string => !!p && p.length > 0,
  );
  if (parts.length === 0) return null;
  return parts
    .map((p) => (p === p.toUpperCase() && p.length > 3 ? p.charAt(0) + p.slice(1).toLowerCase() : p))
    .join(', ');
}
