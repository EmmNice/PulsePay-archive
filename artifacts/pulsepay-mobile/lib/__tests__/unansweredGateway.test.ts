/**
 * A 502 from a gateway is not a decline, and must never be shown as one.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What customers actually saw
 *
 * `Request failed (502)` on a failed data or broadband purchase. That string is built by
 * `lib/api.ts` when a response body cannot be read, and it reached the screen untouched because
 * none of `toUserMessage`'s internal-string markers matched it — there is no colon after
 * "failed", and a bare `(502)` is not followed by "status" or "response".
 *
 * It is the worst available answer to the only question the customer has. It names an HTTP code
 * they cannot act on, and it is silent about their money.
 *
 * ## Two different 502s
 *
 * Our own bill routes return 502 with a body that states the outcome and the refund. Those must
 * keep showing their message verbatim — it is more specific and more reassuring than any
 * fallback. A gateway's 502 carries an HTML page that `readBody` discards, so the error arrives
 * with a status and nothing else, and the outcome is genuinely unknown.
 *
 * These tests hold that line in both directions, because the failure mode of over-correcting is
 * to bury a truthful "you have been refunded" behind generic copy.
 */
import { describe, it, expect } from 'vitest';

import {
  INDETERMINATE_DEBIT_MESSAGE,
  isIndeterminateOutcome,
  isTransportFailure,
  isUnansweredByApi,
  toUserMessage,
} from '../errors';

/** The shape `lib/api.ts` throws: a message, a status, and the parsed body. */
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
    /*
     * The exact body the data route sends on a failed vend. Treating this as unknown would
     * replace a true, specific statement about the customer's refund with a vaguer one.
     */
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
    /*
     * Deliberately narrow. A 500 comes from our own handler, which always sends a body, so a
     * bodyless one is a bug to fix rather than an outcome to describe to a customer.
     */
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
    // Below HTTP: no response at all.
    expect(isIndeterminateOutcome(new Error('Network request failed'))).toBe(true);
    // Above HTTP, below our API: a response, from the wrong thing.
    expect(isIndeterminateOutcome(apiError(502))).toBe(true);
  });

  it('leaves a stated outcome alone', () => {
    expect(isIndeterminateOutcome(apiError(502, { message: 'You have been refunded.' }))).toBe(
      false,
    );
    expect(isIndeterminateOutcome(apiError(422, { code: 'DATA_PLAN_UNAVAILABLE' }))).toBe(false);
  });

  it('is strictly wider than isTransportFailure and agrees with it everywhere it applies', () => {
    /*
     * The rename is only safe if nothing the old predicate caught is now missed — otherwise a
     * timeout stops rendering the unconfirmed-debit screen.
     */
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
    /*
     * The reassurance is the point. A customer who reads this does not need to contact support,
     * and a fallback would send them there.
     */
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
    /*
     * Retrying is the wrong instinct while the outcome is unknown — it is how one purchase becomes
     * two debits. Pinned because "please try again" is the reflex ending for error copy.
     *
     * Asserted as the PROPERTY rather than a literal phrase. It used to require the exact words
     * "do not try again", which then failed when the copy was rewritten to
     * "there is no need to try again" — a change that improves the tone (a bank does not issue
     * orders to a customer who has done nothing wrong) while achieving the identical outcome. A test
     * pinned to one wording turns every copy improvement into a red build for no safety gain.
     *
     * So: it must not ASK them to try again, and it must say something that removes the impulse.
     */
    expect(INDETERMINATE_DEBIT_MESSAGE).not.toMatch(/please try again|try again (now|later|shortly)/i);
    expect(INDETERMINATE_DEBIT_MESSAGE).toMatch(/no need to try again|do not try again/i);
  });

  it('claims neither success nor failure', () => {
    expect(INDETERMINATE_DEBIT_MESSAGE).not.toMatch(/\b(successful|refunded|completed successfully)\b/i);
  });

  it('does not describe PulsePay as waiting on somebody else', () => {
    /*
     * The copy used to read "We sent your payment but did not get a confirmation back" — a bank
     * describing itself as a courier, and telling the customer there is an unnamed third party we
     * are waiting on. Who we buy from is our supply chain and none of their concern.
     *
     * A tier-1 bank shows an unsettled payment as in progress and carries the uncertainty itself.
     */
    expect(INDETERMINATE_DEBIT_MESSAGE).not.toMatch(
      /partner|provider|biller|third part|confirmation back|we cannot say|did not (get|hear)/i,
    );
    // And it must still name the state honestly rather than going silent about it.
    expect(INDETERMINATE_DEBIT_MESSAGE).toMatch(/progress|completing|confirming/i);
  });
});
