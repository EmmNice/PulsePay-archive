import { api } from '@/lib/api';
import type { Tier2Documents } from '@/lib/kycTier2';

/**
 * The KYC contract, as the api-server actually implements it.
 *
 * Two things about this flow drive the whole design and are worth stating up
 * front, because getting either wrong produces a broken product rather than an
 * ugly one:
 *
 * 1. Tier 1 is **202-driven**. `POST /api/kyc/tier1` returns 202 with a `status`
 *    when it needs an OTP or when it is recovering from a provider hiccup. 202 is
 *    `response.ok`, so it is NOT an error — a client that only branches on
 *    ok/not-ok silently treats "we sent you a code" as success and strands the
 *    customer on a screen with no code entry.
 *
 * 2. The BVN, date of birth and phone are **never kept on the device**. The
 *    server encrypts and holds them for the life of the verification session, and
 *    `{ resume: true }` re-drives the same session without resending them. So if
 *    the app is killed mid-verification we recover by asking the server what state
 *    it is in, not by caching PII locally to replay.
 */

export type KycTier = 0 | 1 | 2 | 3;

/** `GET /api/kyc/status` — the raw user row the endpoint returns. */
export interface KycStatus {
  kycTier: KycTier;
  bvnVerified: boolean;
  ninVerified: boolean;
  identityStatus?: 'PENDING' | 'VERIFIED' | 'FAILED' | 'SIMULATED' | null;
  /*
   * There was a vendor-named card-issuer status here. It is gone, and nothing replaces it.
   *
   * No screen ever read it — it was declared, typed as a closed union, and branched on
   * nowhere. The server has stopped returning it because it named a retired issuer and had
   * gone stale: it was only written for that one issuer, so it reported whatever it last
   * said while the real card-issuer record moved on.
   *
   * Card availability is answered by the card endpoints (`cardEligible` on the cards
   * response), which read the issuer's live verdict. This type describes identity KYC.
   */
  kycRejectionReason?: string | null;
  kycStatus?:
    | 'AWAITING_DOCUMENT'
    | 'PENDING_REVIEW'
    | 'APPROVED'
    | 'REJECTED'
    | null;
}

/** `GET /api/kyc/id-types` — Tier 2 accepted documents. */
export interface KycIdType {
  code: string;
  label: string;
  requiresExpiry: boolean;
  hint: string;
}

export interface KycIdTypesResponse {
  idTypes: KycIdType[];
  default: string;
}

/**
 * In-flight Tier 1 session state.
 *
 * `NONE` covers both "never started" and "reached a terminal state", because the
 * server reports terminal states as NONE — there is nothing for the client to
 * resume in either case.
 */
export type IdentitySessionStatus =
  | 'NONE'
  | 'PENDING_OTP'
  | 'VERIFYING_OTP'
  | 'RECOVERING';

export interface IdentitySession {
  status: IdentitySessionStatus;
  code?: string;
  transactionRef?: string;
  maskedPhone?: string;
  expiresAt?: string;
  retryAt?: string;
  retryAfterSeconds?: number;
  message?: string;
  /** Present only when the server is in test mode. Absent in production. */
  sandboxOtp?: string;
}

export interface Tier1Response extends IdentitySession {
  success?: boolean;
  kycTier?: KycTier;
}

export interface VerifyOtpResponse {
  success: boolean;
  kycTier?: KycTier;
  message?: string;
  account?: {
    accountNumber: string;
    bankName: string;
    bankCode: string;
  } | null;
  /**
   * Identity succeeded but wallet provisioning did not. The customer IS verified;
   * surfacing this as a plain failure would be wrong, but hiding it leaves them
   * wondering where their account number is.
   */
  accountProvisioningError?: string;
}

export interface Tier2Response {
  success?: boolean;
  message?: string;
  kycTier?: KycTier;
  /** Present on a 202 — the 9PSB webhook resolves it later. */
  status?: 'PENDING_REVIEW';
}

export const NG_STATES = [
  'Abia',
  'Adamawa',
  'Akwa Ibom',
  'Anambra',
  'Bauchi',
  'Bayelsa',
  'Benue',
  'Borno',
  'Cross River',
  'Delta',
  'Ebonyi',
  'Edo',
  'Ekiti',
  'Enugu',
  'FCT - Abuja',
  'Gombe',
  'Imo',
  'Jigawa',
  'Kaduna',
  'Kano',
  'Katsina',
  'Kebbi',
  'Kogi',
  'Kwara',
  'Lagos',
  'Nasarawa',
  'Niger',
  'Ogun',
  'Ondo',
  'Osun',
  'Oyo',
  'Plateau',
  'Rivers',
  'Sokoto',
  'Taraba',
  'Yobe',
  'Zamfara',
] as const;

export const PROOF_OF_ADDRESS_TYPES = [
  { value: 'UTILITY_BILL', label: 'Utility bill', hint: 'Not older than 3 months' },
  { value: 'BANK_STATEMENT', label: 'Bank statement', hint: 'Showing your address' },
  { value: 'GOVERNMENT_ID', label: 'Government-issued ID', hint: 'Showing your address' },
] as const;

/** Upload constraints enforced server-side by multer; mirrored to fail fast. */
export const KYC_DOC_MAX_BYTES = 5 * 1024 * 1024;
export const KYC_DOC_EXTENSIONS = ['jpg', 'jpeg', 'png', 'pdf', 'webp'];

export const kycApi = {
  status: () => api.get<KycStatus>('/api/kyc/status'),

  idTypes: () => api.get<KycIdTypesResponse>('/api/kyc/id-types'),

  identitySession: () =>
    api.get<IdentitySession>('/api/kyc/identity-session'),

  /**
   * Start (or resume) Tier 1.
   *
   * Returns the parsed body regardless of 200 vs 202 — callers must branch on
   * `status`, not on having got here without throwing.
   */
  tier1: (
    body:
      | { bvn: string; dateOfBirth: string; phone: string; gender?: string; image?: string }
      | { resume: true },
  ) => api.post<Tier1Response>('/api/kyc/tier1', body),

  verifyOtp: (transactionRef: string, otp: string) =>
    api.post<VerifyOtpResponse>('/api/kyc/verify-otp', { transactionRef, otp }),

  /**
   * Tier 2 — the 9PSB `wallet_upgrade` document bundle.
   *
   * `documents` is NOT optional in practice. The provider adapter refuses the
   * upgrade locally when any mandatory §6a field is missing, which is precisely
   * why sending `{ idNumber }` alone always failed. `lib/kycTier2.ts` owns the
   * field list and builds this object; see `buildTier2Documents`.
   */
  tier2: (body: {
    idType: string;
    idNumber: string;
    /**
     * The customer's NIN, required by 9PSB on every Tier 2 upgrade whichever document is uploaded.
     *
     * Not optional in practice, and not the same field as `idNumber`: `idType`/`idNumber` describe
     * the document photographed, and 9PSB refuse the upgrade with `96 nin is required` when this is
     * absent. It equals `idNumber` for a NIN submission and is a separately typed value otherwise.
     */
    nin?: string;
    idExpiryDate?: string;
    phone?: string;
    /**
     * Sits OUTSIDE `documents` on purpose.
     *
     * `documents` is relayed to 9PSB untouched and 9PSB has no postcode field. This one is
     * ours: the server validates it, stores it on the user, and the card KYC sync forwards
     * it to the card issuer, which is the only party that wants it.
     */
    postalCode?: string;
    documents: Tier2Documents;
  }) => api.post<Tier2Response>('/api/kyc/nin', body),

  address: (body: {
    address: string;
    city: string;
    state: string;
    documentType?: string;
  }) =>
    api.post<{ success: boolean; message: string; pendingUpload?: boolean; kycTier?: KycTier }>(
      '/api/kyc/address',
      body,
    ),

  uploadAddressDocument: (file: { uri: string; name: string; type: string }) =>
    api.upload<{ success: boolean; message: string }>(
      '/api/kyc/address/upload',
      'document',
      file,
    ),
};

/**
 * Tier ceilings, for display only.
 *
 * These mirror `TIER_LIMITS` in the api-server so the customer can see what a
 * tier is worth before they start. They are NOT used to decide whether an amount
 * is allowed — the server enforces that, and duplicating the decision here would
 * create a second place for the limits to drift out of date.
 */
/*
 * The grant-aware label helper lives in `lib/accountStanding.ts` and is re-exported here so screens
 * keep one import. It is a separate module because it must be unit-testable, and this file imports
 * `@/lib/api` — an alias vitest does not resolve for modules inside `lib/`.
 */
export { accountStanding, ULTIMATE_LABEL, TIER_LABELS, type AccountStanding } from './accountStanding';

export const TIER_DISPLAY: Record<
  KycTier,
  { label: string; perTransaction: number; daily: number; balanceCap: number }
> = {
  0: { label: 'Basic', perTransaction: 3_000, daily: 3_000, balanceCap: 20_000 },
  1: { label: 'Standard', perTransaction: 50_000, daily: 50_000, balanceCap: 300_000 },
  2: { label: 'Pro', perTransaction: 100_000, daily: 200_000, balanceCap: 500_000 },
  /*
   * Tier 3 is Premium, and its daily allowance is 2,000,000 naira — the figure actually enforced.
   * 5,000,000 is reached only through the Ultimate grant, which is reviewed per customer, so it is
   * deliberately not in this table. Mirrors TIER_LIMITS in api-server/src/limits.ts.
   */
  3: {
    label: 'Premium',
    perTransaction: 2_000_000,
    daily: 2_000_000,
    balanceCap: 5_000_000,
  },
};

/*
 * The decision helpers (`isRetryableOtpError`, `milestoneStates`, `secondsUntil`
 * and friends) live in `lib/kycLogic.ts` so they can be unit tested without
 * pulling in React Native. Re-exported here so screens have a single import.
 */
export {
  isRetryableOtpError,
  isExpiredOtpSession,
  isVerificationInProgress,
  secondsUntil,
  hasExpired,
  milestoneStates,
  validateIdNumber,
  isAcceptedDocumentName,
  type MilestoneState,
} from '@/lib/kycLogic';
