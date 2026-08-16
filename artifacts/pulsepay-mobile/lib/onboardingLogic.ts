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

/** Age in whole years on `asOf`. */
export function ageOn(dateOfBirth: string, asOf: Date): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) return null;

  const [y, m, d] = dateOfBirth.split('-').map(Number);
  const dob = new Date(Date.UTC(y, m - 1, d));

  // Reject a date the calendar rolled over, e.g. 2000-02-31 becoming 2 March.
  if (
    dob.getUTCFullYear() !== y ||
    dob.getUTCMonth() !== m - 1 ||
    dob.getUTCDate() !== d
  ) {
    return null;
  }

  let age = asOf.getUTCFullYear() - y;
  const monthDiff = asOf.getUTCMonth() - (m - 1);
  if (monthDiff < 0 || (monthDiff === 0 && asOf.getUTCDate() < d)) age -= 1;
  return age;
}

/** Mirrors the server's `validateDateOfBirth`. Returns null when acceptable. */
export function validateDateOfBirth(
  dateOfBirth: string,
  asOf: Date = new Date(),
): string | null {
  if (!dateOfBirth) return 'Enter your date of birth.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) {
    return 'Enter your date of birth as YYYY-MM-DD.';
  }

  const age = ageOn(dateOfBirth, asOf);
  if (age === null) return 'That date does not exist. Check the day and month.';
  if (age < 0) return 'That date is in the future.';
  if (age < 18) return 'You must be at least 18 to open a PulsePay account.';
  if (age > 120) return 'Check your date of birth.';
  return null;
}

/**
 * Whether the profile form may be submitted.
 *
 * `city` is deliberately excluded: the server accepts it as optional, and
 * requiring it here would block customers in places that do not use one.
 */
export function isProfileComplete(form: {
  dateOfBirth: string;
  gender: string;
  street: string;
  state: string;
  lga: string;
}): boolean {
  return (
    validateDateOfBirth(form.dateOfBirth) === null &&
    !!form.gender &&
    form.street.trim().length >= 5 &&
    !!form.state &&
    !!form.lga
  );
}

/** The server's minimum street length, so the message is specific. */
export function validateStreet(street: string): string | null {
  if (!street.trim()) return 'Enter your street address.';
  if (street.trim().length < 5) {
    return 'Enter the full street address, including the house number.';
  }
  return null;
}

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
