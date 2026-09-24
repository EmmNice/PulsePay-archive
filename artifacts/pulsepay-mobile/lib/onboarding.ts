import { api } from '@/lib/api';
import type { OnboardingStep } from '@/context/AuthContext';

export interface OnboardingStatus {
  step: OnboardingStep | 'PERSONAL' | 'ADDRESS';
  complete: boolean;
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
    source: 'BVN' | 'SELF' | null;
  };
  address: {
    street: string | null;
    city: string | null;
    state: string | null;
    lga: string | null;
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

  states: (state?: string) =>
    api.get<StatesResponse>(
      state
        ? `/api/onboarding/states?state=${encodeURIComponent(state)}`
        : '/api/onboarding/states',
    ),

  profile: (body: {
    dateOfBirth: string;
    gender: string;
    street: string;
    city?: string;
    state: string;
    lga: string;
    postalCode?: string;
  }) =>
    api.post<{
      success: boolean;
      onboardingStep: 'COMPLETE';
      dateOfBirthFromBvn: boolean;
    }>('/api/onboarding/profile', body),

  createVirtualAccount: () =>
    api.post<{ accountNumber?: string; bankName?: string }>(
      '/api/virtual-account/create',
    ),
};
