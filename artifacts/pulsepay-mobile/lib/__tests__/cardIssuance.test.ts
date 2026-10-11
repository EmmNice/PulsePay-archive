import { describe, expect, it } from 'vitest';
import {
  CARD_ISSUANCE_STATUSES,
  isCardIssuanceProjection,
  isReviewIssuanceStatus,
  isTerminalIssuanceStatus,
  issuanceCustomerMessage,
  issuancePollInterval,
  type CardIssuanceProjection,
} from '../cardIssuance';

const projection = (overrides: Partial<CardIssuanceProjection> = {}): CardIssuanceProjection => ({
  code: 'CARD_ISSUANCE_QUEUED',
  issuanceId: 'f2612f24-89d6-4d2f-8a29-c40e4837ed9b',
  status: 'QUEUED',
  currency: 'NGN',
  issuanceFeeNgn: 2500,
  retryAfterMs: 5000,
  card: { id: 1, cardId: 'ISSUANCE-1', maskedNumber: '••••', expiryMonth: '', expiryYear: '', currency: 'NGN', balance: 0, status: 'pending' },
  ...overrides,
});

describe('durable card issuance contract', () => {
  it('pins the exact status union', () => {
    expect(CARD_ISSUANCE_STATUSES).toEqual([
      'QUEUED', 'ISSUING', 'RETRY', 'PROVIDER_ACCEPTED', 'AWAITING_ACTIVATION',
      'SUCCEEDED', 'REFUND_PENDING', 'REFUNDED', 'OUTCOME_UNKNOWN', 'NEEDS_REVIEW',
    ]);
  });

  it('recognises only the queued envelope and its known statuses', () => {
    expect(isCardIssuanceProjection(projection())).toBe(true);
    expect(isCardIssuanceProjection({ ...projection(), status: 'FAILED' })).toBe(false);
    expect(isCardIssuanceProjection(projection().card)).toBe(false);
  });

  it('bounds server polling, settles financially, and polls review states slowly', () => {
    expect(issuancePollInterval(projection({ retryAfterMs: 10 }))).toBe(1000);
    expect(issuancePollInterval(projection({ retryAfterMs: 120_000 }))).toBe(60_000);
    for (const status of ['SUCCEEDED', 'REFUNDED'] as const) {
      expect(isTerminalIssuanceStatus(status)).toBe(true);
      expect(issuancePollInterval(projection({ status }))).toBe(false);
    }
    for (const status of ['OUTCOME_UNKNOWN', 'NEEDS_REVIEW'] as const) {
      expect(isReviewIssuanceStatus(status)).toBe(true);
      expect(isTerminalIssuanceStatus(status)).toBe(false);
      expect(issuancePollInterval(projection({ status, retryAfterMs: null }))).toBe(60_000);
    }
  });

  it('does not describe review, unknown, or refund outcomes as success', () => {
    expect(issuanceCustomerMessage(projection({ status: 'REFUNDED' }))).toMatch(/returned/i);
    expect(issuanceCustomerMessage(projection({ status: 'OUTCOME_UNKNOWN' }))).toMatch(/not confirmed/i);
    expect(issuanceCustomerMessage(projection({ status: 'NEEDS_REVIEW' }))).toMatch(/support review/i);
  });
});


describe('mobile create-card integration', () => {
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');
  const createSource = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'create-card.tsx'), 'utf8');
  const cardsSource = fs.readFileSync(path.join(__dirname, '..', '..', 'app', '(tabs)', 'cards.tsx'), 'utf8');

  it('persists and owner-polls the issuance instead of treating the envelope as a card', () => {
    expect(createSource).toContain("isCardIssuanceProjection(response)");
    expect(createSource).toContain('saveActiveCardIssuance(saved)');
    expect(createSource).toContain('/api/cards/issuances/${encodeURIComponent(activeIssuance!.issuanceId)}');
    expect(createSource).toContain('issuancePollInterval(query.state.data)');
  });

  it('mints a fresh key after price changes but preserves unchanged retries', () => {
    expect(createSource).toContain('const requestIdempotencyKey = idempotencyKey ?? newIdempotencyKey()');
    const priceChanged = createSource.slice(createSource.indexOf("err.code === 'CARD_PRICE_CHANGED'"));
    expect(priceChanged.slice(0, 250)).toContain('setIdempotencyKey(null)');
  });

  it('only fires success haptics for legacy immediate success or SUCCEEDED', () => {
    expect(createSource.match(/NotificationFeedbackType\.Success/g)).toHaveLength(2);
    expect(createSource).toContain("issuanceProjection.status === 'SUCCEEDED'");
  });

  it('prevents pending card actions and hides duplicate creation entry', () => {
    expect(cardsSource).toContain("target?.status === 'pending'");
    expect(cardsSource).toContain('disabled={targetPending}');
    expect(cardsSource).toContain("action.label !== 'Request New Card'");
  });

  it('treats terminal issuer KYC as attention required instead of an endless spinner', () => {
    expect(createSource).toContain("issuerCode === 'ISSUER_KYC_ACTION_REQUIRED'");
    expect(createSource).toContain("if (issuerRefused) return 'Card profile needs attention'");
  });
});
