import { describe, expect, it } from 'vitest';
import { classifyRestriction, isSafeToRetryWithSameKey } from '../restrictions';

/**
 * The cases that decide whether a customer can be led into sending money twice,
 * or into chasing money that already arrived.
 */

describe('outcomes where money may already have moved', () => {
  /*
   * The single most important assertion in this file. If a timeout is classified
   * as retryable, the UI offers "Try again" on a transfer that may already have
   * debited the customer.
   */
  it('never marks an unconfirmed outcome as retryable', () => {
    for (const code of [
      'PAYMENT_OUTCOME_UNCONFIRMED',
      'TRANSFER_IN_FLIGHT',
      'TIMEOUT',
      'NO_RESPONSE',
      'IDEMPOTENCY_UNAVAILABLE',
      'FUNDING_FAILED_REFUND_FAILED',
      'WITHDRAWAL_FAILED_REVERSAL_FAILED',
    ]) {
      const result = classifyRestriction({ status: 500, code });
      expect(result.action, code).toBe('unconfirmed');
      expect(result.retryable, code).toBe(false);
      expect(result.mayHaveMoved, code).toBe(true);
    }
  });

  it('treats a gateway timeout status as unconfirmed even with no code', () => {
    expect(classifyRestriction({ status: 504 }).action).toBe('unconfirmed');
    expect(classifyRestriction({ status: 408 }).action).toBe('unconfirmed');
    expect(classifyRestriction({ status: 504 }).mayHaveMoved).toBe(true);
  });
});

describe('outcomes that already succeeded', () => {
  it('classifies a duplicate as already done rather than as a failure', () => {
    for (const code of [
      'DUPLICATE_TRANSACTION',
      'IDEMPOTENCY_KEY_REUSED',
      'TRANSACTION_COMPLETED',
      'ALREADY_REVERSED',
    ]) {
      const result = classifyRestriction({ status: 409, code });
      expect(result.action, code).toBe('already-done');
      expect(result.retryable, code).toBe(false);
      // Not "may have moved" — it definitively did, and is known.
      expect(result.mayHaveMoved, code).toBe(false);
    }
  });

  it('falls back to already-done on a bare 409', () => {
    expect(classifyRestriction({ status: 409 }).action).toBe('already-done');
  });
});

describe('routing the customer somewhere useful', () => {
  it('sends unverified customers to KYC and carries the required tier', () => {
    const result = classifyRestriction({
      status: 403,
      code: 'KYC_TIER_REQUIRED',
      data: { code: 'KYC_TIER_REQUIRED', requiredTier: 2 },
    });
    expect(result.action).toBe('verify-identity');
    expect(result.requiredTier).toBe(2);
  });

  it('recognises a required tier on a 403 with no code', () => {
    const result = classifyRestriction({ status: 403, data: { requiredTier: 1 } });
    expect(result.action).toBe('verify-identity');
    expect(result.requiredTier).toBe(1);
  });

  it('routes a missing PIN to PIN setup rather than to an error', () => {
    expect(classifyRestriction({ status: 400, code: 'PIN_REQUIRED' }).action).toBe(
      'set-pin',
    );
  });

  it('routes an idle session to a step-up rather than a logout', () => {
    expect(classifyRestriction({ status: 401, code: 'STEP_UP_REQUIRED' }).action).toBe(
      'step-up',
    );
    expect(
      classifyRestriction({ status: 401, code: 'SESSION_IDLE_EXPIRED' }).action,
    ).toBe('step-up');
  });

  it('flags an internal recipient so the internal rail is used', () => {
    expect(
      classifyRestriction({ status: 400, code: 'ACCOUNT_IS_INTERNAL' }).action,
    ).toBe('use-internal-rail');
  });
});

describe('restrictions that should not be retried', () => {
  it('marks risk and compliance blocks as blocked, not retryable', () => {
    for (const code of [
      'TRANSFERS_RESTRICTED',
      'TRANSFER_HOLD_ACTIVE',
      'COMPLIANCE_BLOCKED',
      'TRANSACTION_BLOCKED_RISK',
      'FRAUD_CONFIRMED',
      'ACCOUNT_LOCKED',
    ]) {
      const result = classifyRestriction({ status: 403, code });
      expect(result.action, code).toBe('blocked');
      expect(result.retryable, code).toBe(false);
    }
  });

  it('marks ceilings and rate limits as wait', () => {
    for (const code of [
      'VELOCITY_HOURLY_COUNT_EXCEEDED',
      'VELOCITY_DAILY_COUNT_EXCEEDED',
      'RATE_LIMITED',
      'KYC_BALANCE_CAP_EXCEEDED',
      'LIMIT_REACHED',
    ]) {
      expect(classifyRestriction({ status: 429, code }).action, code).toBe('wait');
    }
  });

  it('falls back to wait on a bare 429', () => {
    expect(classifyRestriction({ status: 429 }).action).toBe('wait');
  });
});

describe('defaults', () => {
  it('treats an unknown code as a transient failure', () => {
    const result = classifyRestriction({ status: 500, code: 'SOMETHING_NEW' });
    expect(result.action).toBe('retry');
    expect(result.retryable).toBe(true);
  });

  it('does not throw on junk input', () => {
    expect(classifyRestriction(null).action).toBe('retry');
    expect(classifyRestriction(undefined).action).toBe('retry');
    expect(classifyRestriction('a string').action).toBe('retry');
  });
});

describe('retrying with the same idempotency key', () => {
  /*
   * Reusing the key is what makes a retry safe: the server recognises the second
   * attempt as the same intent. So retry AND unconfirmed both qualify — for the
   * unconfirmed case, replaying the same key is precisely how the real outcome is
   * discovered without risking a second debit.
   */
  it('allows a same-key replay for transient and unconfirmed failures', () => {
    expect(isSafeToRetryWithSameKey({ status: 500 })).toBe(true);
    expect(
      isSafeToRetryWithSameKey({ status: 504, code: 'PAYMENT_OUTCOME_UNCONFIRMED' }),
    ).toBe(true);
  });

  it('refuses a replay for blocks, ceilings and completed work', () => {
    expect(isSafeToRetryWithSameKey({ status: 403, code: 'TRANSFERS_RESTRICTED' })).toBe(
      false,
    );
    expect(isSafeToRetryWithSameKey({ status: 429, code: 'RATE_LIMITED' })).toBe(false);
    expect(
      isSafeToRetryWithSameKey({ status: 409, code: 'DUPLICATE_TRANSACTION' }),
    ).toBe(false);
    expect(isSafeToRetryWithSameKey({ status: 403, code: 'KYC_REQUIRED' })).toBe(false);
  });
});


describe('a transfer the bank refused outright', () => {
  /*
   * The other half of the pair at the top of this file, and the reason it needs its
   * own action rather than sharing one.
   *
   * `TRANSFER_NOT_SENT` arrives as a 502 and means the opposite of a timeout: the
   * provider refused the request before creating a transaction, a status query
   * confirmed the transfer does not exist, and the debit is queued to be returned.
   * Nothing moved, and we know it.
   *
   * Before this classification existed the code fell through to the generic `retry`
   * default — and on `send-external.tsx`, `retry` puts the message on the PIN pad and
   * keeps the review sheet open. The customer would read "this did not go through"
   * while looking at a live Send button.
   */
  it('classifies it as not-sent, not as a transient failure', () => {
    const result = classifyRestriction({ status: 502, code: 'TRANSFER_NOT_SENT' });
    expect(result.action).toBe('not-sent');
  });

  it('does not claim the money may have moved, because it provably did not', () => {
    /*
     * The distinction that matters to the customer: `mayHaveMoved` drives copy telling
     * them to watch their history for a transfer that is never going to appear.
     */
    const result = classifyRestriction({ status: 502, code: 'TRANSFER_NOT_SENT' });
    expect(result.mayHaveMoved).toBe(false);
    expect(classifyRestriction({ status: 504 }).mayHaveMoved).toBe(true);
  });

  it('offers no same-key replay, which the backend would refuse for ever', () => {
    /*
     * Not a safety limit — nothing moved, so a second attempt cannot double-pay. The
     * key is spent: the backend settled it with this refusal and replays the same
     * answer. A genuine second attempt is a new payment with a new key.
     */
    expect(isSafeToRetryWithSameKey({ status: 502, code: 'TRANSFER_NOT_SENT' })).toBe(false);
    expect(classifyRestriction({ status: 502, code: 'TRANSFER_NOT_SENT' }).retryable).toBe(false);
  });

  it('is still distinguishable from a bare 502 with no code', () => {
    /*
     * A 5xx with no code really is unknown, and must keep the transient treatment.
     * Only the explicit code carries the "we asked, it does not exist" evidence.
     */
    expect(classifyRestriction({ status: 502 }).action).toBe('retry');
  });
});
