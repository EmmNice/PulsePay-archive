import { tier2MilestoneState } from '@workspace/kyc-tier2';

export type KycTierValue = 0 | 1 | 2 | 3;

export interface ErrorLike {
  status?: number;
  code?: string;
  data?: Record<string, unknown>;
}

export function isRetryableOtpError(error: ErrorLike | null | undefined): boolean {
  if (!error) return false;
  if (error.code === 'OTP_SESSION_EXPIRED') return false;
  if (error.code === 'OTP_INVALID') return true;
  return error.data?.canRetry === true;
}

export function isExpiredOtpSession(error: ErrorLike | null | undefined): boolean {
  if (!error) return false;
  return error.code === 'OTP_SESSION_EXPIRED';
}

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
  identityStatus?: string | null;
}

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

export function validateIdNumber(
  idType: string,
  idNumber: string,
): string | null {
  const trimmed = idNumber.trim();
  if (!trimmed) return 'Enter your ID number.';
  if (idType === '1') {
    return /^\d{11}$/.test(trimmed) ? null : 'Your NIN must be 11 digits.';
  }
  return /^[A-Za-z0-9][A-Za-z0-9 -]{2,19}$/.test(trimmed)
    ? null
    : 'Enter the ID number exactly as printed on the document.';
}

export function isAcceptedDocumentName(name: string): boolean {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return ['jpg', 'jpeg', 'png', 'pdf', 'webp'].includes(ext);
}
