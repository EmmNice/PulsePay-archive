import { describe, expect, it } from 'vitest';
import { classifyFacialFailure } from '../facialLogic';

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
    expect(
      classifyFacialFailure({ code: 'FACIAL_VERIFICATION_FAILED' }).attemptsLeft,
    ).toBeUndefined();
  });
});
