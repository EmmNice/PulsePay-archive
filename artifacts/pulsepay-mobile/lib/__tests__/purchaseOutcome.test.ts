/**
 * A purchase screen may not claim more than the provider told us.
 *
 * ## The finding
 *
 * All four bill screens called `setSuccess(true)` on any 2xx and ignored the
 * `providerStatus` the server had always been sending. So "accepted, outcome
 * unknown" and "confirmed delivered" rendered the same green screen — and a
 * purchase the reconciler later refunded had already been reported as a success.
 *
 * Nothing asserted what the success screen claimed, which is how it survived. The
 * assertions below are about the CLAIM, not the layout.
 */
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
    // Never celebrated — the money came back, nothing was delivered.
    expect(shouldCelebrate(out!)).toBe(false);
  });

  it('falls back to the generic refunded copy when the server sent no message', () => {
    const out = describeRefundedError({ status: 409, data: { refunded: true } }, WHAT);
    expect(out).not.toBeNull();
    expect(out!.body).toMatch(/refunded|returned/i);
    expect(out!.what).toBe(WHAT);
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
    /*
     * The exact case the user hit: a 201 with providerStatus "pending" rendered
     * "Airtime Sent!". The money has left, but nobody has confirmed the airtime
     * arrived.
     */
    const out = describePurchaseOutcome({ status: 'processing', providerStatus: 'pending' }, WHAT);
    expect(out.delivered).toBe(false);
    expect(out.tone).toBe('pending');
    expect(shouldCelebrate(out)).toBe(false);
    expect(out.showHistoryHint).toBe(true);
  });

  it('never claims success without an explicit delivered', () => {
    /*
     * Fails CLOSED. An older server build, a proxy dropping the field, or a shape
     * we do not recognise must not be read as confirmation — under-claiming costs
     * a glance at the history, over-claiming is the bug.
     */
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
    // Cannot currently reach the client on a 2xx, but if that changes a refund
    // must not fall through to the default and read as pending-but-fine.
    const out = describePurchaseOutcome({ status: 'refunded', providerStatus: 'pending' }, WHAT);
    expect(out.delivered).toBe(false);
    expect(out.title).toMatch(/not completed/i);
    // Widened from /returned to your wallet/: the copy was restandardised to bank
    // phrasing ("refunded in full"). What must hold is the PROMISE, not the wording.
    expect(out.body).toMatch(/refunded|returned/i);
  });

  it('lets a ledger failure override a delivered provider status', () => {
    // If our own ledger says the money came back, that wins — the customer's
    // balance is the thing they can check.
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
    // Both halves matter. "Processing" alone invites "did you take my money?", and
    // the auto-refund is the reassurance that makes waiting acceptable.
    const body = describePurchaseOutcome({ providerStatus: 'pending' }, WHAT).body;
    expect(body).toMatch(/debited/i);
    // Same widening. The guarantee is that a failure self-corrects without the
    // customer chasing it; "refunded automatically" states it as a bank would.
    expect(body).toMatch(/refunded automatically|return the money automatically/i);
  });
});
