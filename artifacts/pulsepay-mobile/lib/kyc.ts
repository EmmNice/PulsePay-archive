import { api } from '@/lib/api';
import type { Tier2Documents } from '@/lib/kycTier2';

export type KycTier = 0 | 1 | 2 | 3;

export interface KycStatus {
  kycTier: KycTier;
  bvnVerified: boolean;
  ninVerified: boolean;
  identityStatus?: 'PENDING' | 'VERIFIED' | 'FAILED' | 'SIMULATED' | null;
  kycRejectionReason?: string | null;
  kycStatus?:
    | 'AWAITING_DOCUMENT'
    | 'PENDING_REVIEW'
    | 'APPROVED'
    | 'REJECTED'
    | null;
}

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
  accountProvisioningError?: string;
}

export interface Tier2Response {
  success?: boolean;
  message?: string;
  kycTier?: KycTier;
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

export const KYC_DOC_MAX_BYTES = 5 * 1024 * 1024;
export const KYC_DOC_EXTENSIONS = ['jpg', 'jpeg', 'png', 'pdf', 'webp'];

export const kycApi = {
  status: () => api.get<KycStatus>('/api/kyc/status'),

  idTypes: () => api.get<KycIdTypesResponse>('/api/kyc/id-types'),

  identitySession: () =>
    api.get<IdentitySession>('/api/kyc/identity-session'),

  tier1: (
    body:
      // Date of birth and gender are omitted when registration already holds them; the server reads them from the account.
      | { bvn: string; dateOfBirth?: string; phone: string; gender?: string; image?: string }
      | { resume: true },
  ) => api.post<Tier1Response>('/api/kyc/tier1', body),

  verifyOtp: (transactionRef: string, otp: string) =>
    api.post<VerifyOtpResponse>('/api/kyc/verify-otp', { transactionRef, otp }),

  tier2: (body: {
    idType: string;
    idNumber: string;
    nin?: string;
    idExpiryDate?: string;
    phone?: string;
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

export { accountStanding, ULTIMATE_LABEL, TIER_LABELS, type AccountStanding } from './accountStanding';

export const TIER_DISPLAY: Record<
  KycTier,
  { label: string; perTransaction: number; daily: number; balanceCap: number }
> = {
  0: { label: 'Basic', perTransaction: 3_000, daily: 3_000, balanceCap: 20_000 },
  1: { label: 'Standard', perTransaction: 50_000, daily: 50_000, balanceCap: 300_000 },
  2: { label: 'Pro', perTransaction: 100_000, daily: 200_000, balanceCap: 500_000 },
  3: {
    label: 'Premium',
    perTransaction: 2_000_000,
    daily: 2_000_000,
    balanceCap: 5_000_000,
  },
};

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
