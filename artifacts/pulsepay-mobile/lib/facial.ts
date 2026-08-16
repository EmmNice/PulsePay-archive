import { api } from '@/lib/api';

/**
 * Facial verification. Two distinct uses of the same biometric, deliberately kept
 * apart because confusing them would be a security bug rather than a UX one.
 *
 * 1. KYC FACIAL (Tier 1). A selfie sent as the optional `image` on
 *    `POST /api/kyc/tier1` switches the identity check to 9PSB's FACIAL type,
 *    which settles synchronously — no SMS, no OTP screen. On success the server
 *    also stores the photo as the account's face baseline.
 *
 * 2. ACCOUNT UNLOCK. `POST /api/auth/facial-verification` compares a live selfie
 *    against that baseline to clear `requiresFacialVerification`. It is
 *    unauthenticated by design, since the customer cannot sign in yet.
 *
 * The second one does NOT create a session, does not grant a tier, and does not
 * lift a transfer hold — it only clears the unlock flag. Treating it as a login
 * would hand an attacker a way in with a photograph.
 */

export interface FacialStatus {
  /** The provider is configured and reachable. */
  available: boolean;
  /** This account can use facial unlock — i.e. a baseline exists. */
  eligible: boolean;
  /** What to offer instead when facial is not an option. */
  fallback: 'password_reset' | null;
}

export interface FacialVerifyResult {
  verified: boolean;
  message?: string;
  confidence?: number;
  method?: string;
}

export const facialApi = {
  /**
   * Whether facial unlock is possible for this account.
   *
   * The server answers identically for an unknown account, on purpose — a
   * differing response would let anyone test whether an email is registered.
   */
  status: (userId: string) =>
    api.get<FacialStatus>(
      `/api/auth/facial-verification/status?userId=${encodeURIComponent(userId)}`,
    ),

  verify: (userId: string, image: string) =>
    api.post<FacialVerifyResult>('/api/auth/facial-verification', {
      userId,
      image,
    }),
};

/*
 * The failure classifier lives in `lib/facialLogic.ts` so it can be unit tested without
 * pulling in React Native. Re-exported here so screens have a single import.
 */
export {
  classifyFacialFailure,
  type FacialFailure,
} from '@/lib/facialLogic';
