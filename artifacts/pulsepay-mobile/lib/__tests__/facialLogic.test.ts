import { describe, expect, it } from 'vitest';
import { classifyFacialFailure } from '../facialLogic';

/**
 * Facial verification failures.
 *
 * The distinction that matters is `failed` versus `blocked`. A failure means try again
 * in better light; a block means the attempt budget is spent and no amount of retrying
 * will help until the window passes. Showing "try again" against a block wastes the
 * customer's time on something that cannot succeed, and this is the screen a locked-out
 * customer reaches when they are already frustrated.
 */

describe('facial failure classification', () => {
  it('separates a poor match from an exhausted budget', () => {
    const failed = classifyFacialFailure({
      code: 'FACIAL_VERIFICATION_FAILED',
      data: { code: 'FACIAL_VERIFICATION_FAILED', attemptsLeft: 2 },
    });
    expect(failed.failure).toBe('failed');
    expect(failed.attemptsLeft).toBe(2);

    const blocked = classifyFacialFailure({
      code: 'FACIAL_VERIFICATION_BLOCKED',
      data: { code: 'FACIAL_VERIFICATION_BLOCKED', blockedUntil: '2026-08-16T12:00:00Z' },
    });
    expect(blocked.failure).toBe('blocked');
    expect(blocked.blockedUntil).toBe('2026-08-16T12:00:00Z');
    expect(blocked.attemptsLeft).toBeUndefined();
  });

  /*
   * "Not required" is a success in disguise: the flag the customer came here to clear is
   * already clear. Treating it as an error would leave them staring at a camera for no
   * reason.
   */
  it('treats not-required as something to route past', () => {
    expect(
      classifyFacialFailure({ code: 'FACIAL_VERIFICATION_NOT_REQUIRED' }).failure,
    ).toBe('not-required');
  });

  it('reads the code from a nested data object', () => {
    expect(
      classifyFacialFailure({ data: { code: 'FACIAL_VERIFICATION_BLOCKED' } }).failure,
    ).toBe('blocked');
  });

  it('falls back to other for anything unrecognised', () => {
    expect(classifyFacialFailure({ status: 500 }).failure).toBe('other');
    expect(classifyFacialFailure(null).failure).toBe('other');
    expect(classifyFacialFailure(undefined).failure).toBe('other');
  });

  it('does not invent an attempt count', () => {
    // A missing attemptsLeft must stay undefined so the screen can omit the sentence
    // rather than claiming "0 tries left".
    expect(
      classifyFacialFailure({ code: 'FACIAL_VERIFICATION_FAILED' }).attemptsLeft,
    ).toBeUndefined();
  });
});
