import { describe, it, expect } from 'vitest';
import { describePurchaseOutcome, describeRefundedError, shouldCelebrate } from '../purchaseOutcome';

const WHAT = '₦200 Glo airtime';

describe('a refunded bill error becomes a clean result, not a form error', () => {
  it('turns a 409 { refunded: true } into a not-delivered outcome carrying the server message', () => {
    const out = describeRefundedError(
      { status: 409, data: { refunded: true, message: 'We cannot process airtime payments just yet. Nothing has been charged to your wallet.' } },
      WHAT,
    );
    expect(out).not.toBeNull();
    expect(out!.delivered).toBe(false);
    expect(out!.body).toContain('Nothing has been charged');
    expect(shouldCelebrate(out!)).toBe(false);
  });

  it('falls back to the generic refunded copy when the server sent no message', () => {
    const out = describeRefundedError({ status: 409, data: { refunded: true } }, WHAT);
    expect(out).not.toBeNull();
    expect(out!.body).toMatch(/refunded|returned/i);
    expect(out!.what).toBe(WHAT);
  });

  it('never renders provider paths or response codes as customer instructions', () => {
    const out = describeRefundedError(
      {
        status: 409,
        data: {
          refunded: true,
          message: '9PSB VAS POST /vas/api/v1/topup/airtime failed (responseCode 300)',
        },
      },
      WHAT,
    );
    expect(out).not.toBeNull();
    expect(out!.body).toContain('refunded in full');
    expect(out!.body).not.toMatch(/9PSB|responseCode|\/vas\/api/i);
  });

  it('is null for a wrong-PIN 4xx, so the PIN keypad still handles it', () => {
    expect(describeRefundedError({ status: 400, data: { code: 'WRONG_PIN' } }, WHAT)).toBeNull();
    expect(describeRefundedError({ status: 409, data: {} }, WHAT)).toBeNull();
  });

  it('is null for a transport error with no status', () => {
    expect(describeRefundedError(new Error('Network request failed'), WHAT)).toBeNull();
  });
});

describe('only a confirmed delivery is reported as done', () => {
  it('celebrates when the provider says delivered', () => {
    const out = describePurchaseOutcome({ status: 'completed', providerStatus: 'delivered' }, WHAT);
    expect(out.delivered).toBe(true);
    expect(out.tone).toBe('success');
    expect(shouldCelebrate(out)).toBe(true);
  });

  it('does NOT celebrate a merely accepted vend', () => {
    const out = describePurchaseOutcome({ status: 'processing', providerStatus: 'pending' }, WHAT);
    expect(out.delivered).toBe(false);
    expect(out.tone).toBe('pending');
    expect(shouldCelebrate(out)).toBe(false);
    expect(out.showHistoryHint).toBe(true);
  });

  it('never claims success without an explicit delivered', () => {
    for (const response of [
      {},
      null,
      undefined,
      { status: 'completed' },
      { providerStatus: null },
      { providerStatus: '' },
      { providerStatus: 'DELIVERED_MAYBE' },
      { providerStatus: 'unknown' },
      { status: 'completed', providerStatus: undefined },
    ]) {
      const out = describePurchaseOutcome(response as any, WHAT);
      expect(out.delivered).toBe(false);
      expect(shouldCelebrate(out)).toBe(false);
    }
  });

  it('accepts the field whatever case it arrives in', () => {
    expect(describePurchaseOutcome({ providerStatus: 'DELIVERED' }, WHAT).delivered).toBe(true);
    expect(describePurchaseOutcome({ providerStatus: 'Delivered' }, WHAT).delivered).toBe(true);
  });

  it('reports a refund as not completed, never as success', () => {
    const out = describePurchaseOutcome({ status: 'refunded', providerStatus: 'pending' }, WHAT);
    expect(out.delivered).toBe(false);
    expect(out.title).toMatch(/not completed/i);
    expect(out.body).toMatch(/refunded|returned/i);
  });

  it('lets a ledger failure override a delivered provider status', () => {
    expect(describePurchaseOutcome({ status: 'refunded', providerStatus: 'delivered' }, WHAT).delivered).toBe(false);
  });
});

describe('the copy is honest about what happened', () => {
  it('names the purchase in both branches', () => {
    expect(describePurchaseOutcome({ providerStatus: 'delivered' }, WHAT).body).toContain(WHAT);
    expect(describePurchaseOutcome({ providerStatus: 'pending' }, WHAT).body).toContain(WHAT);
  });

  it('does not use the word Successful for a pending vend', () => {
    const out = describePurchaseOutcome({ providerStatus: 'pending' }, WHAT);
    expect(`${out.title} ${out.body}`.toLowerCase()).not.toContain('success');
    expect(`${out.title} ${out.body}`.toLowerCase()).not.toMatch(/\bsent\b(?!.*network)/);
  });

  it('tells the customer the money moved AND that a failure self-corrects', () => {
    const body = describePurchaseOutcome({ providerStatus: 'pending' }, WHAT).body;
    expect(body).toMatch(/debited/i);
    expect(body).toMatch(/refunded automatically|return the money automatically/i);
  });
});
