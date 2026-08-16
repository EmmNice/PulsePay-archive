import { describe, expect, it } from 'vitest';
import {
  hasExpired,
  isAcceptedDocumentName,
  isExpiredOtpSession,
  isRetryableOtpError,
  isVerificationInProgress,
  milestoneStates,
  secondsUntil,
  validateIdNumber,
} from '../kycLogic';

/**
 * These cover the decisions where being wrong costs a customer their progress or
 * their money, rather than merely looking wrong.
 */

describe('OTP failure classification', () => {
  /*
   * The important pair. 9PSB returns the same provider code for "wrong digits"
   * and "this session is dead", so the two MUST be distinguished by the code the
   * api-server derives, not by status or message.
   */
  it('keeps the customer on the code screen for a wrong code', () => {
    const wrongCode = { status: 400, code: 'OTP_INVALID', data: { canRetry: true } };
    expect(isRetryableOtpError(wrongCode)).toBe(true);
    expect(isExpiredOtpSession(wrongCode)).toBe(false);
  });

  it('sends the customer back to the start for a dead session', () => {
    const dead = { status: 410, code: 'OTP_SESSION_EXPIRED' };
    expect(isRetryableOtpError(dead)).toBe(false);
    expect(isExpiredOtpSession(dead)).toBe(true);
  });

  it('trusts canRetry when no code is present', () => {
    expect(isRetryableOtpError({ status: 400, data: { canRetry: true } })).toBe(true);
    expect(isRetryableOtpError({ status: 400, data: {} })).toBe(false);
  });

  /*
   * A 500 is neither. Treating it as expired would discard a live 15-minute
   * session because our own server hiccuped.
   */
  it('does not discard the session on an unrelated server error', () => {
    const serverFault = { status: 500 };
    expect(isRetryableOtpError(serverFault)).toBe(false);
    expect(isExpiredOtpSession(serverFault)).toBe(false);
  });

  it('handles a missing error object', () => {
    expect(isRetryableOtpError(null)).toBe(false);
    expect(isExpiredOtpSession(undefined)).toBe(false);
  });
});

describe('in-progress detection', () => {
  it('recognises both in-progress codes', () => {
    expect(isVerificationInProgress({ code: 'IDENTITY_CHECK_IN_PROGRESS' })).toBe(true);
    expect(isVerificationInProgress({ code: 'OTP_VERIFICATION_IN_PROGRESS' })).toBe(true);
  });

  // Compatibility path for an older server build during a rolling deploy.
  it('recognises a coded-less 409 by its message', () => {
    expect(
      isVerificationInProgress({
        status: 409,
        data: { message: 'A verification is already in progress' },
      }),
    ).toBe(true);
    expect(
      isVerificationInProgress({ status: 409, data: { message: 'duplicate request' } }),
    ).toBe(true);
  });

  it('does not treat every 409 as in progress', () => {
    expect(
      isVerificationInProgress({ status: 409, data: { message: 'BVN already used' } }),
    ).toBe(false);
    expect(isVerificationInProgress({ status: 400 })).toBe(false);
  });
});

describe('countdowns', () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);

  it('rounds up so a countdown never displays zero while time remains', () => {
    expect(secondsUntil(new Date(now + 1).toISOString(), now)).toBe(1);
    expect(secondsUntil(new Date(now + 15_000).toISOString(), now)).toBe(15);
  });

  it('floors at zero rather than going negative', () => {
    expect(secondsUntil(new Date(now - 5_000).toISOString(), now)).toBe(0);
  });

  it('treats missing or unparseable timestamps as no wait', () => {
    expect(secondsUntil(undefined, now)).toBe(0);
    expect(secondsUntil('not a date', now)).toBe(0);
  });

  it('detects expiry inclusively', () => {
    expect(hasExpired(new Date(now).toISOString(), now)).toBe(true);
    expect(hasExpired(new Date(now + 1000).toISOString(), now)).toBe(false);
    expect(hasExpired(undefined, now)).toBe(false);
  });
});

describe('milestone states', () => {
  it('locks later steps until their prerequisite is met', () => {
    const fresh = milestoneStates({ kycTier: 0 });
    expect(fresh.bvn).toBe('action');
    expect(fresh.identity).toBe('locked');
    expect(fresh.address).toBe('locked');
  });

  it('opens the next step once the previous one is verified', () => {
    const tier1 = milestoneStates({ kycTier: 1, bvnVerified: true });
    expect(tier1.bvn).toBe('verified');
    expect(tier1.identity).toBe('action');
    expect(tier1.address).toBe('locked');
  });

  /*
   * The tier number alone must be enough. GET /api/kyc/status self-heals drift
   * between the booleans and the tier, so a tier 2 user with a stale ninVerified
   * flag must still see step 2 as done rather than being asked to redo it.
   */
  it('derives completion from the tier when the flags lag behind', () => {
    const drifted = milestoneStates({ kycTier: 2, bvnVerified: false, ninVerified: false });
    expect(drifted.bvn).toBe('verified');
    expect(drifted.identity).toBe('verified');
    expect(drifted.address).toBe('action');
  });

  it('shows the address step as pending while an agent reviews it', () => {
    const pending = milestoneStates({ kycTier: 2, kycStatus: 'PENDING_REVIEW' });
    expect(pending.address).toBe('pending');
  });

  it('invites a resubmission after a rejection', () => {
    const rejected = milestoneStates({ kycTier: 2, kycStatus: 'REJECTED' });
    expect(rejected.address).toBe('rejected');
  });

  // A rejection at tier 3 must not un-verify an already granted tier.
  it('keeps a granted tier 3 verified regardless of a stale status string', () => {
    const granted = milestoneStates({ kycTier: 3, kycStatus: 'REJECTED' });
    expect(granted.address).toBe('verified');
  });

  it('reports progress as a fraction of three tiers', () => {
    expect(milestoneStates({ kycTier: 0 }).progress).toBe(0);
    expect(milestoneStates({ kycTier: 3 }).progress).toBe(1);
  });

  it('treats a missing status as tier 0', () => {
    expect(milestoneStates(null).tier).toBe(0);
    expect(milestoneStates(undefined).bvn).toBe('action');
  });
});

describe('identity number validation', () => {
  it('requires exactly 11 digits for a NIN', () => {
    expect(validateIdNumber('1', '12345678901')).toBeNull();
    expect(validateIdNumber('1', '1234567890')).toMatch(/11 digits/);
    expect(validateIdNumber('1', '123456789012')).toMatch(/11 digits/);
    expect(validateIdNumber('1', 'ABCDEFGHIJK')).toMatch(/11 digits/);
  });

  it('accepts alphanumeric references for other document types', () => {
    expect(validateIdNumber('2', 'ABC12345')).toBeNull();
    expect(validateIdNumber('3', 'PVC 90210')).toBeNull();
    expect(validateIdNumber('4', 'A01234567')).toBeNull();
  });

  it('rejects an empty or too-short reference', () => {
    expect(validateIdNumber('2', '')).toMatch(/Enter your ID number/);
    expect(validateIdNumber('2', '  ')).toMatch(/Enter your ID number/);
    expect(validateIdNumber('2', 'AB')).toMatch(/as printed/);
  });
});

describe('document extensions', () => {
  it('accepts the extensions the upload endpoint allows', () => {
    for (const name of ['bill.jpg', 'bill.JPEG', 'bill.png', 'bill.pdf', 'bill.webp']) {
      expect(isAcceptedDocumentName(name)).toBe(true);
    }
  });

  it('rejects anything else', () => {
    for (const name of ['bill.heic', 'bill.docx', 'bill', 'bill.pdf.exe']) {
      expect(isAcceptedDocumentName(name)).toBe(false);
    }
  });
});
