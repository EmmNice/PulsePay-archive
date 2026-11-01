/**
 * Pure logic for facial enrollment (screen: app/face-enrollment.tsx).
 *
 * Capture runs in Smile ID's hosted Web SDK, opened in the system browser via
 * expo-web-browser's auth session — already in the shipped binary, so no native build is needed.
 * The page hands back only `session` and `job` ids by deep link. The app never decides a result:
 * it asks the server, which asks Smile ID.
 */

export const FACE_CAPTURE_RETURN_URL = 'pulsepay://face-enrollment';

export const TERMINAL_STATUSES = new Set(['PASSED', 'FAILED', 'REVIEW', 'ERROR', 'EXPIRED']);

/** Tell the capture page to return to the app by deep link instead of finishing on the web. */
export function toMobileCaptureUrl(captureUrl: string): string {
  if (!captureUrl.includes('#')) return captureUrl;
  return captureUrl.includes('&r=app') ? captureUrl : `${captureUrl}&r=app`;
}

export interface CaptureReturn {
  sessionId: string | null;
  jobId: string | null;
  cancelled: boolean;
}

export function parseCaptureReturn(url: string | null | undefined): CaptureReturn {
  if (!url || !url.startsWith(FACE_CAPTURE_RETURN_URL)) return { sessionId: null, jobId: null, cancelled: true };
  const query = url.split('?')[1] ?? '';
  const params = new URLSearchParams(query);
  const job = params.get('job');
  return {
    sessionId: params.get('session'),
    jobId: job && /^job_[0-9a-z_]{4,64}$/i.test(job) ? job : null,
    cancelled: params.get('cancelled') === '1',
  };
}

export type EnrollmentBlocker =
  | 'unavailable'
  | 'kyc'
  | 'review'
  | 'locked'
  | 'limit'
  | 'already'
  | 'restricted'
  | 'other';

export function classifyIdentityError(code: string | null | undefined): EnrollmentBlocker {
  switch (code) {
    case 'FACIAL_ENROLLMENT_UNAVAILABLE':
    case 'PROVIDER_UNAVAILABLE':
      return 'unavailable';
    case 'KYC_NOT_VERIFIED':
      return 'kyc';
    case 'IDENTITY_UNDER_REVIEW':
      return 'review';
    case 'FACIAL_LOCKED':
      return 'locked';
    case 'DAILY_LIMIT_REACHED':
    case 'RATE_LIMITED':
      return 'limit';
    case 'ALREADY_ENROLLED':
      return 'already';
    case 'ACCOUNT_RESTRICTED':
      return 'restricted';
    default:
      return 'other';
  }
}

export function blockerMessage(blocker: EnrollmentBlocker): string {
  switch (blocker) {
    case 'unavailable':
      return "Face enrollment isn't available right now. Your account and payments are not affected.";
    case 'kyc':
      return 'Verify your BVN first. Your face is linked to your verified identity.';
    case 'review':
      return 'We need to review your identity before you can enroll your face. Contact support.';
    case 'locked':
      return 'Too many unsuccessful face checks. Try again later.';
    case 'limit':
      return "You've reached today's limit for face checks. Try again tomorrow.";
    case 'already':
      return 'Your face is already enrolled.';
    case 'restricted':
      return "Face enrollment isn't available on this account.";
    default:
      return 'Something went wrong. Please try again.';
  }
}

/**
 * What the enrollment screen should say before offering capture, from the server's view of the
 * customer's identity. Enrollment is only offered once 9PSB has confirmed an identity.
 */
export function enrollmentGate(identity: {
  vaultVerified: boolean;
  submission: { status: string; rejectionReason: string | null };
} | null | undefined): { canEnroll: boolean; message: string | null; action: 'kyc' | null } {
  if (!identity) return { canEnroll: false, message: null, action: null };
  if (identity.vaultVerified) return { canEnroll: true, message: null, action: null };
  if (identity.submission.status === 'PENDING') {
    return {
      canEnroll: false,
      message: "Your identity is being verified by our banking partner. You can enroll your face once it's approved.",
      action: null,
    };
  }
  if (identity.submission.status === 'REJECTED') {
    return {
      canEnroll: false,
      // The server sends customer-safe copy; never a provider's raw decline text.
      message: identity.submission.rejectionReason ?? "Your identity details weren't approved. Correct them and submit again.",
      action: 'kyc',
    };
  }
  if (identity.submission.status === 'VERIFIED') {
    // Verified at onboarding, but the verified identity record is not in place yet (a customer
    // verified before it existed, or a record still being written). Not something they can fix.
    return {
      canEnroll: false,
      message: "We're finishing setting up your verified identity. Please try again a little later.",
      action: null,
    };
  }
  return { canEnroll: false, message: blockerMessage('kyc'), action: 'kyc' };
}

export function statusCopy(status: string): { title: string; body: string; ok: boolean } {
  switch (status) {
    case 'PASSED':
      return { title: 'Face enrolled', body: 'Your face is linked to your verified PulsePay identity.', ok: true };
    case 'FAILED':
      return {
        title: "We couldn't confirm it was you",
        body: 'Use good light, remove anything covering your face, and follow the on-screen steps.',
        ok: false,
      };
    case 'REVIEW':
      return { title: 'Under review', body: "We need a closer look. We'll let you know.", ok: false };
    case 'EXPIRED':
      return { title: 'Session expired', body: 'Start again when you are ready.', ok: false };
    case 'ERROR':
      return { title: 'Something went wrong', body: 'Please try again shortly.', ok: false };
    default:
      return { title: 'Checking…', body: 'This usually takes a few seconds.', ok: false };
  }
}

/** Poll schedule for the server-side result: quick at first, then backing off, ~2 minutes total. */
export function pollDelays(): number[] {
  return [1500, 2000, 2000, 3000, 3000, 4000, 5000, 5000, 8000, 8000, 10000, 10000, 15000, 15000, 15000];
}
