export type OnboardingStepValue = 'ACCOUNT' | 'VERIFY' | 'PROFILE' | 'COMPLETE';

const STEP_ORDER: OnboardingStepValue[] = [
  'ACCOUNT',
  'VERIFY',
  'PROFILE',
  'COMPLETE',
];

export function normaliseStep(value: unknown): OnboardingStepValue {
  switch (value) {
    case 'VERIFY':
      return 'VERIFY';
    case 'PERSONAL':
    case 'ADDRESS':
    case 'PROFILE':
      return 'PROFILE';
    case 'COMPLETE':
      return 'COMPLETE';
    default:
      return 'ACCOUNT';
  }
}

export function stepIndex(value: unknown): number {
  return STEP_ORDER.indexOf(normaliseStep(value));
}

export {
  ageOn,
  validateDateOfBirth,
  validateStreet,
  validateProfile,
  isProfileComplete,
  normaliseDateOfBirth,
  dateOfBirthBounds,
  MIN_STREET_LENGTH,
  MIN_AGE_YEARS,
  MAX_AGE_YEARS,
  type ProfileForm,
  type ProfileField,
  type ProfileErrors,
} from '@workspace/onboarding-profile';

export type AccountNextAction =
  | 'COMPLETE_ONBOARDING'
  | 'GENERATE_ACCOUNT'
  | 'VERIFY_IDENTITY'
  | 'RETRY_PROVISIONING'
  | 'NOTHING';

export function routeForNextAction(action: AccountNextAction): string | null {
  switch (action) {
    case 'COMPLETE_ONBOARDING':
      return '/onboarding/profile';
    case 'VERIFY_IDENTITY':
      return '/kyc';
    case 'GENERATE_ACCOUNT':
    case 'RETRY_PROVISIONING':
      return '/onboarding/account';
    case 'NOTHING':
    default:
      return null;
  }
}
