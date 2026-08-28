/**
 * KYC decisions that do not need the network or React Native.
 *
 * Kept separate from `lib/kyc.ts` for one practical reason: `lib/kyc.ts` imports
 * the API client, which imports `react-native`, whose published source is
 * Flow-typed and cannot be parsed by the test runner's transform. Anything that
 * imports it becomes untestable. The rules below are exactly the ones worth
 * having tests for — they decide whether a customer keeps a live verification
 * session or is sent back to the beginning — so they live where tests can reach
 * them.
 */

import { tier2MilestoneState } from '@workspace/kyc-tier2';

export type KycTierValue = 0 | 1 | 2 | 3;

/** The subset of an API error these rules need, so no ApiError import is required. */
export interface ErrorLike {
  status?: number;
  code?: string;
  data?: Record<string, unknown>;
}

/**
 * Whether a failed OTP submission should keep the customer on the code screen.
 *
 * 9PSB returns provider code 41 for BOTH "wrong digits" and "this session no
 * longer exists". The api-server disambiguates by inspecting the provider message
 * and emits `OTP_INVALID` (with `canRetry: true`) or `OTP_SESSION_EXPIRED`.
 *
 * Both directions of getting this wrong are bad, which is why it is a named
 * function with tests rather than an inline condition:
 *   • treating everything as fatal throws away a live 15-minute session because
 *     someone fat-fingered one digit;
 *   • treating everything as retryable leaves a customer typing codes into a
 *     session that can never accept one, until the screen expires.
 */
export function isRetryableOtpError(error: ErrorLike | null | undefined): boolean {
  if (!error) return false;
  if (error.code === 'OTP_SESSION_EXPIRED') return false;
  if (error.code === 'OTP_INVALID') return true;
  return error.data?.canRetry === true;
}

/**
 * Whether an OTP failure means the session is gone and Tier 1 must restart.
 *
 * Note this is not simply `!isRetryableOtpError(...)`: an unrelated failure such
 * as a 500 or a dropped connection is neither retryable-in-place nor a reason to
 * discard the session. Only an explicit expiry is.
 */
export function isExpiredOtpSession(error: ErrorLike | null | undefined): boolean {
  if (!error) return false;
  return error.code === 'OTP_SESSION_EXPIRED';
}

/**
 * Whether a `POST /api/kyc/tier1` rejection is really "a check is already
 * running", which should be shown as recovery rather than as an error.
 *
 * The 409 shape exists because the server holds a short lease while a provider
 * call is in flight. During a rolling deploy an older server build can answer the
 * same situation with a message and no code, so the message is checked too. This
 * is a compatibility shim, and it is safe to delete once no old build is serving.
 */
export function isVerificationInProgress(
  error: ErrorLike | null | undefined,
): boolean {
  if (!error) return false;
  if (
    error.code === 'IDENTITY_CHECK_IN_PROGRESS' ||
    error.code === 'OTP_VERIFICATION_IN_PROGRESS'
  ) {
    return true;
  }
  if (error.status !== 409) return false;
  const message =
    typeof error.data?.message === 'string' ? error.data.message : '';
  return /progress|duplicate/i.test(message);
}

/** Seconds remaining until an ISO timestamp, floored at zero. */
export function secondsUntil(
  iso: string | undefined | null,
  now: number,
): number {
  if (!iso) return 0;
  const target = new Date(iso).getTime();
  if (Number.isNaN(target)) return 0;
  const ms = target - now;
  return ms > 0 ? Math.ceil(ms / 1000) : 0;
}

/** Whether a session's expiry has passed, so its panel should be dropped. */
export function hasExpired(
  iso: string | undefined | null,
  now: number,
): boolean {
  if (!iso) return false;
  const target = new Date(iso).getTime();
  if (Number.isNaN(target)) return false;
  return target <= now;
}

export type MilestoneState =
  | 'verified'
  | 'pending'
  | 'rejected'
  | 'action'
  | 'locked';

export interface KycStatusLike {
  kycTier?: number;
  bvnVerified?: boolean;
  ninVerified?: boolean;
  kycStatus?: string | null;
  /**
   * Tier 2 review state from the provider. Was missing here, which is why a
   * pending or declined Tier 2 upgrade rendered as an untouched step.
   */
  identityStatus?: string | null;
}

/**
 * The state of each of the three customer-visible KYC milestones.
 *
 * Derived in one place because the ordering rules are easy to get subtly wrong.
 * In particular a later step must read as `locked` rather than `action` until its
 * prerequisite is met — the backend will reject an out-of-order submission
 * ("Complete Tier 1 (BVN verification) first"), so offering the button at all
 * produces a guaranteed error the customer cannot interpret.
 */
export function milestoneStates(status: KycStatusLike | null | undefined): {
  bvn: MilestoneState;
  identity: MilestoneState;
  address: MilestoneState;
  tier: KycTierValue;
  progress: number;
} {
  const tier = (status?.kycTier ?? 0) as KycTierValue;
  const bvnVerified = status?.bvnVerified === true || tier >= 1;
  const identityVerified = status?.ninVerified === true || tier >= 2;

  const bvn: MilestoneState = bvnVerified ? 'verified' : 'action';

  /*
   * Delegated to the shared package so the web app cannot describe the same
   * provider state differently. It adds the pending and declined cases this
   * function used to omit.
   */
  const identity: MilestoneState = tier2MilestoneState(status);

  let address: MilestoneState;
  if (tier >= 3) {
    address = 'verified';
  } else if (status?.kycStatus === 'PENDING_REVIEW') {
    address = 'pending';
  } else if (status?.kycStatus === 'REJECTED') {
    address = 'rejected';
  } else if (identityVerified) {
    address = 'action';
  } else {
    address = 'locked';
  }

  return { bvn, identity, address, tier, progress: tier / 3 };
}

/**
 * Client-side validation for a Tier 2 identity number.
 *
 * Mirrors `validateKycId` in the api-server so an obvious mistake is caught
 * before a network round trip. The server still validates — this is a courtesy,
 * not the enforcement point, and it must not be the only check.
 */
export function validateIdNumber(
  idType: string,
  idNumber: string,
): string | null {
  const trimmed = idNumber.trim();
  if (!trimmed) return 'Enter your ID number.';
  // Type "1" is the NIN, which is always exactly 11 digits.
  if (idType === '1') {
    return /^\d{11}$/.test(trimmed) ? null : 'Your NIN must be 11 digits.';
  }
  return /^[A-Za-z0-9][A-Za-z0-9 -]{2,19}$/.test(trimmed)
    ? null
    : 'Enter the ID number exactly as printed on the document.';
}

/** Whether a filename is an extension the KYC upload endpoint accepts. */
export function isAcceptedDocumentName(name: string): boolean {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return ['jpg', 'jpeg', 'png', 'pdf', 'webp'].includes(ext);
}
