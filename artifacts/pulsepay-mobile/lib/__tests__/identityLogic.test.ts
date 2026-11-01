import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  enrollmentGate,
  blockerMessage,
  classifyIdentityError,
  parseCaptureReturn,
  pollDelays,
  statusCopy,
  toMobileCaptureUrl,
} from '../identityLogic';

const SID = '0e186954-7e8f-4c2c-8105-1f48d740a5d7';

describe('capture hand-off', () => {
  it('asks the capture page to return to the app', () => {
    const url = `https://pulsepay.com.ng/identity/face-capture#s=${SID}&c=tok`;
    expect(toMobileCaptureUrl(url)).toBe(`${url}&r=app`);
    expect(toMobileCaptureUrl(`${url}&r=app`)).toBe(`${url}&r=app`);
  });

  it('reads only ids from the return deep link', () => {
    expect(parseCaptureReturn(`pulsepay://face-enrollment?session=${SID}&job=job_01h2xcejqtf2nbrexx3vqjhp41`)).toEqual({
      sessionId: SID,
      jobId: 'job_01h2xcejqtf2nbrexx3vqjhp41',
      cancelled: false,
    });
  });

  it('treats a dismissed browser or a foreign URL as cancelled', () => {
    expect(parseCaptureReturn(null).cancelled).toBe(true);
    expect(parseCaptureReturn('https://evil.example/identity/face-capture?session=x&job=job_abcd').cancelled).toBe(true);
  });

  it('drops a malformed job id instead of forwarding it', () => {
    expect(parseCaptureReturn(`pulsepay://face-enrollment?session=${SID}&job=../../x`).jobId).toBeNull();
  });

  it('ignores any outcome a link might carry', () => {
    const back = parseCaptureReturn(`pulsepay://face-enrollment?session=${SID}&job=job_abcd&status=PASSED&verified=1`);
    expect(Object.keys(back).sort()).toEqual(['cancelled', 'jobId', 'sessionId']);
  });
});

describe('the screen never decides the result itself', () => {
  const screen = readFileSync(join(__dirname, '..', '..', 'app', 'face-enrollment.tsx'), 'utf8');

  it('takes the shown result from the server session, not from the browser outcome', () => {
    expect(screen).toMatch(/identityApi\.complete\(/);
    expect(screen).toMatch(/setResult\(view\)/);
    expect(screen).not.toMatch(/setResult\(\{[^}]*status:\s*['"]PASSED/);
  });

  it('collects explicit consent before starting', () => {
    expect(screen).toMatch(/disabled=\{!agreed/);
  });

  it('only PASSED reads as success', () => {
    for (const s of ['FAILED', 'REVIEW', 'ERROR', 'EXPIRED', 'SUBMITTED']) expect(statusCopy(s).ok).toBe(false);
    expect(statusCopy('PASSED').ok).toBe(true);
  });
});

describe('server refusals map to plain messages', () => {
  it.each([
    ['FACIAL_ENROLLMENT_UNAVAILABLE', 'unavailable'],
    ['KYC_NOT_VERIFIED', 'kyc'],
    ['IDENTITY_UNDER_REVIEW', 'review'],
    ['FACIAL_LOCKED', 'locked'],
    ['DAILY_LIMIT_REACHED', 'limit'],
    ['ALREADY_ENROLLED', 'already'],
    [undefined, 'other'],
  ])('%s → %s', (code, blocker) => {
    expect(classifyIdentityError(code as any)).toBe(blocker);
    expect(blockerMessage(classifyIdentityError(code as any)).length).toBeGreaterThan(10);
  });

  it('polls for about two minutes, not forever', () => {
    const total = pollDelays().reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(60_000);
    expect(total).toBeLessThan(180_000);
  });
});

describe('enrollment is offered only after 9PSB has confirmed the identity', () => {
  it('pending submission: wait, no capture', () => {
    const g = enrollmentGate({ vaultVerified: false, submission: { status: 'PENDING', rejectionReason: null } });
    expect(g).toMatchObject({ canEnroll: false, action: null });
    expect(g.message).toMatch(/being verified/);
  });
  it('rejected submission: shows the server copy and sends the customer to correct and resubmit', () => {
    const g = enrollmentGate({ vaultVerified: false, submission: { status: 'REJECTED', rejectionReason: 'Check your details and submit again.' } });
    expect(g).toMatchObject({ canEnroll: false, action: 'kyc', message: 'Check your details and submit again.' });
  });
  it('verified at onboarding but no vault record yet: cannot enroll, and is NOT told to verify again', () => {
    const g = enrollmentGate({ vaultVerified: false, submission: { status: 'VERIFIED', rejectionReason: null } });
    expect(g).toMatchObject({ canEnroll: false, action: null });
    expect(g.message).not.toMatch(/verify your bvn/i);
  });
  it('confirmed identity: enroll', () => {
    expect(enrollmentGate({ vaultVerified: true, submission: { status: 'PENDING', rejectionReason: null } }).canEnroll).toBe(true);
  });
});
