/**
 * Telling "you are not signed in" apart from "the request did not get through".
 *
 * ## The bug this exists for
 *
 * Two places discarded a credential on *any* failure:
 *
 *   - `initAuth` ran `GET /api/auth/me` at cold start and called `clearSession()`
 *     from a bare `catch`. So opening the app on the underground, or during a
 *     thirty-second API deploy, or on a 502 from the proxy, signed the customer
 *     out — they had done nothing wrong and their session was still perfectly
 *     valid on the server.
 *   - `biometricLogin` deleted the stored biometric token on every non-2xx. A rate
 *     limit (429) or a transient 500 therefore *un-enrolled the device*, and quick
 *     sign-in stopped working permanently until the customer went back into
 *     Settings and set it up again. That is the "biometric stops working later"
 *     report.
 *
 * The asymmetry matters. Discarding a credential is destructive and, for the
 * biometric token, not recoverable without the customer noticing a switch has
 * silently turned itself off. Keeping one that turns out to be dead costs a single
 * failed request. So the rule is: only forget when the server has actually said the
 * credential is no good.
 */

/** The shape of a rejection worth reasoning about. `ApiError` from lib/api.ts satisfies it. */
export interface FailureLike {
  status?: unknown;
  code?: unknown;
}

function statusOf(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const status = (err as FailureLike).status;
  return typeof status === 'number' && Number.isFinite(status) ? status : null;
}

function codeOf(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as FailureLike).code;
  return typeof code === 'string' && code ? code : null;
}

/**
 * Codes the server uses when it has destroyed the session itself.
 *
 * Listed for the message, not the decision — any 401 means the session is not
 * usable — but a recognised code lets the UI say why instead of "please sign in".
 */
export const SESSION_ENDED_CODES = [
  'SESSION_EXPIRED',
  'SESSION_IDLE_EXPIRED',
  'SESSION_REVOKED',
] as const;

/**
 * Has the server actually rejected our identity?
 *
 * 401 only. Not 403: a 403 means "we know who you are and you may not do this" —
 * a suspended account, a missing KYC tier, a step-up requirement — and none of
 * those are reasons to throw away a working session and drop the customer at the
 * login screen. Not 5xx, not 429, and not a thrown network error, all of which say
 * nothing whatsoever about the credential.
 */
export function isSessionRejected(err: unknown): boolean {
  return statusOf(err) === 401;
}

/** Whether the stored session cookie should be deleted in response to this failure. */
export function shouldClearStoredSession(err: unknown): boolean {
  return isSessionRejected(err);
}

/** Whether a failure was the network rather than an answer from the server. */
export function isTransportFailure(err: unknown): boolean {
  return statusOf(err) === null;
}

/**
 * Should the stored biometric login token be forgotten?
 *
 * The token is single-use and rotated on every redemption, and the server revokes
 * it outright on a credential change, a suspension or a device mismatch. So a 401
 * or 403 means this copy is genuinely spent or withdrawn and keeping it would offer
 * a button that authenticates the customer and then fails.
 *
 * Everything else keeps it:
 *   - `null` status — the request never arrived; the token is untouched.
 *   - 408/425/429 — timeout, too-early, rate limited. The enrolment is fine.
 *   - 5xx — the server broke. Un-enrolling a device because of a deploy is the bug.
 */
export function shouldForgetBiometricCredential(err: unknown): boolean {
  const status = statusOf(err);
  if (status === null) return false;
  return status === 401 || status === 403;
}

/**
 * The same decision from a raw status, for the call site that reads `response.ok`
 * rather than catching an `ApiError`.
 */
export function shouldForgetBiometricCredentialForStatus(status: number): boolean {
  return status === 401 || status === 403;
}

/** A sentence for a failure that was not the customer's fault. */
export function transientFailureMessage(err: unknown): string {
  if (isTransportFailure(err)) {
    return 'We could not reach PulsePay. Check your connection and try again.';
  }
  const status = statusOf(err);
  if (status === 429) return 'Too many attempts. Wait a moment and try again.';
  return 'PulsePay is having a problem right now. Please try again shortly.';
}

/** Whether the session ended for a reason the server named. */
export function sessionEndedCode(err: unknown): string | null {
  if (!isSessionRejected(err)) return null;
  const code = codeOf(err);
  return code && (SESSION_ENDED_CODES as readonly string[]).includes(code) ? code : null;
}
