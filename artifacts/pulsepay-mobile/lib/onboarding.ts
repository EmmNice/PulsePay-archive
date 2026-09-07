import { api } from '@/lib/api';
import type { OnboardingStep } from '@/context/AuthContext';

/** `GET /api/onboarding/status` */
export interface OnboardingStatus {
  step: OnboardingStep | 'PERSONAL' | 'ADDRESS';
  complete: boolean;
  /** Human-readable outstanding items, in order. Empty once complete. */
  missing: string[];
  contact: {
    emailVerified: boolean;
    phoneVerified: boolean;
    phoneRequired: boolean;
    maskedPhone: string | null;
  };
  personal: {
    dateOfBirth: string | null;
    gender: string | null;
    /** BVN-sourced values are authoritative and must not be overwritten. */
    source: 'BVN' | 'SELF' | null;
  };
  address: {
    street: string | null;
    city: string | null;
    state: string | null;
    lga: string | null;
    /** Required by the USD card issuer only. Null for everyone who onboarded before it was asked. */
    postalCode: string | null;
  };
  account: {
    kycTier: number;
    bvnVerified: boolean;
    ninVerified: boolean;
    identityStatus: string | null;
    kycStatus: string | null;
    kycRejectionReason: string | null;
    provisioned: boolean;
    provisioningError: string | null;
    nextAction:
      | 'COMPLETE_ONBOARDING'
      | 'GENERATE_ACCOUNT'
      | 'VERIFY_IDENTITY'
      | 'RETRY_PROVISIONING'
      | 'NOTHING';
  };
}

export interface StatesResponse {
  states: string[];
  lgas?: string[];
}

export const onboardingApi = {
  status: () => api.get<OnboardingStatus>('/api/onboarding/status'),

  /** Unauthenticated. Pass a state to get that state's LGAs. */
  states: (state?: string) =>
    api.get<StatesResponse>(
      state
        ? `/api/onboarding/states?state=${encodeURIComponent(state)}`
        : '/api/onboarding/states',
    ),

  /**
   * The only step-writing endpoint. Personal details and address go together in
   * ONE request — they used to be two, and the old endpoints now answer 409
   * ONBOARDING_STEPS_MERGED.
   */
  profile: (body: {
    dateOfBirth: string;
    gender: string;
    street: string;
    city?: string;
    state: string;
    lga: string;
    /** Optional. Required by the USD card issuer only — 9PSB asks for no postcode anywhere. */
    postalCode?: string;
  }) =>
    api.post<{
      success: boolean;
      onboardingStep: 'COMPLETE';
      dateOfBirthFromBvn: boolean;
    }>('/api/onboarding/profile', body),

  /** Provision the 9PSB NUBAN. Requires onboarding COMPLETE and KYC tier >= 1. */
  createVirtualAccount: () =>
    api.post<{ accountNumber?: string; bankName?: string }>(
      '/api/virtual-account/create',
    ),
};
