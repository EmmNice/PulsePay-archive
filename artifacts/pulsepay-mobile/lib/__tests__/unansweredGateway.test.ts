import { describe, it, expect } from 'vitest';

import {
  INDETERMINATE_DEBIT_MESSAGE,
  isIndeterminateOutcome,
  isTransportFailure,
  isUnansweredByApi,
  toUserMessage,
} from '../errors';

function apiError(status: number, body: Record<string, unknown> = {}) {
  const message =
    (typeof body.message === 'string' && body.message) ||
    (typeof body.error === 'string' && body.error) ||
    `Request failed (${status})`;
  const err = Object.assign(new Error(message), {
    name: 'ApiError',
    status,
    data: body,
    code: typeof body.code === 'string' ? body.code : undefined,
  });
  return err;
}

describe('isUnansweredByApi', () => {
  it('is true for a bodyless 502, 503 and 504', () => {
    for (const status of [502, 503, 504]) {
      expect(isUnansweredByApi(apiError(status)), String(status)).toBe(true);
    }
  });

  it('is false when our own route wrote the 502', () => {
    const err = apiError(502, {
      message: 'Data bundle could not be delivered. You have been refunded.',
      refunded: true,
    });
    expect(isUnansweredByApi(err)).toBe(false);
  });

  it('is false for a body carrying only an error or only a code', () => {
    expect(isUnansweredByApi(apiError(502, { error: 'upstream declined' }))).toBe(false);
    expect(isUnansweredByApi(apiError(502, { code: 'ISSUER_REFUSED' }))).toBe(false);
  });

  it('is false for a bodyless 500', () => {
    expect(isUnansweredByApi(apiError(500))).toBe(false);
  });

  it('is false for the 4xx statuses that mean the request was understood and refused', () => {
    for (const status of [400, 401, 403, 422, 429]) {
      expect(isUnansweredByApi(apiError(status)), String(status)).toBe(false);
    }
  });

  it('is false for a plain error with no status', () => {
    expect(isUnansweredByApi(new Error('Network request failed'))).toBe(false);
    expect(isUnansweredByApi(null)).toBe(false);
    expect(isUnansweredByApi('502')).toBe(false);
  });
});

describe('isIndeterminateOutcome', () => {
  it('covers both layers at which an answer can go missing', () => {
    expect(isIndeterminateOutcome(new Error('Network request failed'))).toBe(true);
    expect(isIndeterminateOutcome(apiError(502))).toBe(true);
  });

  it('leaves a stated outcome alone', () => {
    expect(isIndeterminateOutcome(apiError(502, { message: 'You have been refunded.' }))).toBe(
      false,
    );
    expect(isIndeterminateOutcome(apiError(422, { code: 'DATA_PLAN_UNAVAILABLE' }))).toBe(false);
  });

  it('is strictly wider than isTransportFailure and agrees with it everywhere it applies', () => {
    const transportFailures = [
      new Error('Network request failed'),
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
      Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
    ];
    for (const err of transportFailures) {
      expect(isTransportFailure(err), err.message).toBe(true);
      expect(isIndeterminateOutcome(err), err.message).toBe(true);
    }
  });
});

describe('toUserMessage never shows the raw HTTP string', () => {
  it('replaces "Request failed (502)" with copy for the situation', () => {
    const shown = toUserMessage(apiError(502), 'bill');
    expect(shown).not.toContain('502');
    expect(shown).not.toMatch(/request failed/i);
  });

  it('replaces it in every context, not just bill', () => {
    for (const context of ['generic', 'bill', 'load', 'transfer', 'card'] as const) {
      const shown = toUserMessage(apiError(504), context);
      expect(shown, context).not.toMatch(/request failed \(\d{3}\)/i);
    }
  });

  it('still shows our own refund message word for word', () => {
    const stated = 'We could not complete this data purchase. Your wallet has been refunded.';
    expect(toUserMessage(apiError(502, { message: stated, refunded: true }), 'bill')).toBe(stated);
  });

  it('does not mistake a legitimate message that merely mentions a failure', () => {
    const stated = 'This payment did not go through. Your wallet was not charged.';
    expect(toUserMessage(apiError(502, { message: stated }), 'bill')).toBe(stated);
  });
});

describe('the indeterminate copy stays honest', () => {
  it('does not invite a retry', () => {
    expect(INDETERMINATE_DEBIT_MESSAGE).not.toMatch(/please try again|try again (now|later|shortly)/i);
    expect(INDETERMINATE_DEBIT_MESSAGE).toMatch(/no need to try again|do not try again/i);
  });

  it('claims neither success nor failure', () => {
    expect(INDETERMINATE_DEBIT_MESSAGE).not.toMatch(/\b(successful|refunded|completed successfully)\b/i);
  });

  it('does not describe PulsePay as waiting on somebody else', () => {
    expect(INDETERMINATE_DEBIT_MESSAGE).not.toMatch(
      /partner|provider|biller|third part|confirmation back|we cannot say|did not (get|hear)/i,
    );
    expect(INDETERMINATE_DEBIT_MESSAGE).toMatch(/progress|completing|confirming/i);
  });
});
