import type { Card } from './types';

export const CARD_ISSUANCE_STATUSES = [
  'QUEUED',
  'ISSUING',
  'RETRY',
  'PROVIDER_ACCEPTED',
  'AWAITING_ACTIVATION',
  'SUCCEEDED',
  'REFUND_PENDING',
  'REFUNDED',
  'OUTCOME_UNKNOWN',
  'NEEDS_REVIEW',
] as const;

export type CardIssuanceStatus = (typeof CARD_ISSUANCE_STATUSES)[number];

export interface CardIssuanceProjection {
  code: 'CARD_ISSUANCE_QUEUED';
  issuanceId: string;
  status: CardIssuanceStatus;
  currency: 'USD' | 'NGN';
  issuanceFeeNgn: number;
  retryAfterMs: number | null;
  operationalState?: {
    operatorActionRequired?: boolean;
    automaticRetry?: boolean;
    blocksNewIssuance?: boolean;
    message?: string | null;
  };
  card: Card;
}

export const MIN_ISSUANCE_POLL_MS = 1_000;
export const MAX_ISSUANCE_POLL_MS = 60_000;
const DEFAULT_ISSUANCE_POLL_MS = 5_000;

export function isCardIssuanceProjection(value: unknown): value is CardIssuanceProjection {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<CardIssuanceProjection>;
  return candidate.code === 'CARD_ISSUANCE_QUEUED'
    && typeof candidate.issuanceId === 'string'
    && CARD_ISSUANCE_STATUSES.includes(candidate.status as CardIssuanceStatus)
    && (candidate.currency === 'USD' || candidate.currency === 'NGN')
    && typeof candidate.issuanceFeeNgn === 'number'
    && (candidate.retryAfterMs === null || typeof candidate.retryAfterMs === 'number')
    && !!candidate.card;
}

export function isTerminalIssuanceStatus(status: CardIssuanceStatus): boolean {
  return status === 'SUCCEEDED' || status === 'REFUNDED';
}

export function isReviewIssuanceStatus(status: CardIssuanceStatus): boolean {
  return status === 'OUTCOME_UNKNOWN' || status === 'NEEDS_REVIEW';
}

export function issuancePollInterval(projection?: CardIssuanceProjection): number | false {
  if (!projection || isTerminalIssuanceStatus(projection.status)) return false;
  if (isReviewIssuanceStatus(projection.status)) return MAX_ISSUANCE_POLL_MS;
  const requested = projection.retryAfterMs ?? DEFAULT_ISSUANCE_POLL_MS;
  return Math.min(MAX_ISSUANCE_POLL_MS, Math.max(MIN_ISSUANCE_POLL_MS, requested));
}

export function issuanceCustomerMessage(projection: CardIssuanceProjection): string {
  switch (projection.status) {
    case 'SUCCEEDED':
      return `Your ${projection.currency} card is ready.`;
    case 'REFUNDED':
      return `We could not create your ${projection.currency} card. The ₦${projection.issuanceFeeNgn.toLocaleString('en-NG', { minimumFractionDigits: 2 })} issuance fee has been returned to your wallet.`;
    case 'OUTCOME_UNKNOWN':
      return 'The issuer has not confirmed whether the card was created. We will not charge again or retry automatically while support investigates.';
    case 'NEEDS_REVIEW':
      return 'Your card needs a support review. You do not need to create another one; we will update you after the review.';
    case 'REFUND_PENDING':
      return 'We could not complete the card request and are returning the issuance fee to your wallet.';
    default:
      return `Your ${projection.currency} card request was accepted and is still processing. You can leave this screen; processing continues securely in the background.`;
  }
}
