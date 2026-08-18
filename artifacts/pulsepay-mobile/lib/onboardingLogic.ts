/**
 * Onboarding validation and step logic, free of React Native imports so it can be
 * unit tested.
 *
 * Every rule here mirrors a server-side check. The point is not to replace the
 * server's validation — it stays authoritative — but to avoid a round trip that
 * comes back with a code the customer cannot act on. The age rule in particular
 * is worth catching locally: a rejection after submitting a full form, phrased as
 * `DOB_INVALID`, tells an under-18 customer nothing.
 */

export type OnboardingStepValue = 'ACCOUNT' | 'VERIFY' | 'PROFILE' | 'COMPLETE';

const STEP_ORDER: OnboardingStepValue[] = [
  'ACCOUNT',
  'VERIFY',
  'PROFILE',
  'COMPLETE',
];

/**
 * Fold the retired step names into the current ones.
 *
 * `PERSONAL` and `ADDRESS` were merged into `PROFILE`. The server's status
 * endpoint returns the raw column value without normalising it, so a customer who
 * signed up before the merge still reports one of the old names. Without this they
 * would be routed to a step that no longer has a screen.
 */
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

/*
 * The profile-form rules now live in `@workspace/onboarding-profile` and are
 * re-exported here so screens keep their existing import path.
 *
 * They moved because the web app had NO version of them: it silently disabled its
 * submit button, leaving a customer who tripped an invisible rule on a dead screen
 * with no message and no way off it. Mobile's messages were the good ones, so they
 * became the shared ones rather than being reimplemented a third time.
 */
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

/**
 * Where to send a customer based on the server's `nextAction`.
 *
 * The server already computed the priority order, so this only maps it to a route.
 * Recomputing the decision on the client is how the two drift apart.
 */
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
