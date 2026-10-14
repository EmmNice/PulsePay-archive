import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinPaymentDraft } from '../types';

vi.mock('@/lib/api', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(async () => ({
      success: true,
      status: 'completed',
      providerStatus: 'delivered',
    })),
  },
  BILL_REQUEST_TIMEOUT_MS: 45_000,
  newIdempotencyKey: vi.fn(() => 'fin-test-idempotency-key'),
}));

vi.mock('@/lib/errors', () => ({
  isIndeterminateOutcome: vi.fn(() => false),
}));

vi.mock('@/lib/purchaseOutcome', () => ({
  describePurchaseOutcome: vi.fn(() => ({ delivered: true, body: 'Payment delivered.' })),
}));

vi.mock('@/lib/providerBrands', () => ({
  CABLE_BRANDS: [],
  DISCO_BRANDS: [],
  NETWORK_BRANDS: [],
}));

import { api } from '@/lib/api';
import { pulsePayFinPaymentAdapter } from '../pulsePayAdapter';

const paymentCases: Array<{ path: string; draft: FinPaymentDraft }> = [
  {
    path: '/api/transfers/internal',
    draft: {
      kind: 'transfer',
      amount: 100,
      recipient: {
        kind: 'internal',
        accountNumber: '0123456789',
        accountName: 'Ada Customer',
        bankName: 'PulsePay',
        userId: 'recipient-id',
      },
    },
  },
  {
    path: '/api/transfers/external',
    draft: {
      kind: 'transfer',
      amount: 100,
      recipient: {
        kind: 'external',
        accountNumber: '0123456789',
        accountName: 'Ada Customer',
        bankName: 'Example Bank',
        bankCode: '001',
      },
    },
  },
  {
    path: '/api/airtime/topup',
    draft: { kind: 'airtime', amount: 100, network: 'mtn', phoneNumber: '08012345678' },
  },
  {
    path: '/api/data/topup',
    draft: {
      kind: 'data',
      amount: 100,
      network: 'mtn',
      phoneNumber: '08012345678',
      planId: 'plan-id',
    },
  },
  {
    path: '/api/electricity/pay',
    draft: {
      kind: 'electricity',
      amount: 500,
      provider: 'ikeja',
      meterNumber: '12345678901',
      meterType: 'prepaid',
    },
  },
  {
    path: '/api/cable/pay',
    draft: {
      kind: 'cable',
      amount: 1000,
      provider: 'dstv',
      smartcardNumber: '12345678901',
      planName: 'compact',
    },
  },
];

describe('PulsePay Fin payment adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(paymentCases)('sends the transaction PIN to the secured $path endpoint', async ({ path, draft }) => {
    await pulsePayFinPaymentAdapter.submitPayment({
      draft,
      pin: '1234',
      idempotencyKey: 'fin-test-idempotency-key',
    });

    expect(api.post).toHaveBeenCalledWith(
      path,
      expect.objectContaining({ pin: '1234' }),
      expect.objectContaining({ idempotencyKey: 'fin-test-idempotency-key' }),
    );
  });

  it('lets the server price data from its own plan catalogue', async () => {
    const dataCase = paymentCases.find(({ draft }) => draft.kind === 'data');
    if (!dataCase) throw new Error('Data adapter test case is missing.');

    await pulsePayFinPaymentAdapter.submitPayment({
      draft: dataCase.draft,
      pin: '1234',
      idempotencyKey: 'fin-test-idempotency-key',
    });

    const call = vi.mocked(api.post).mock.calls[0];
    expect(call?.[1]).not.toHaveProperty('amount');
  });
});
