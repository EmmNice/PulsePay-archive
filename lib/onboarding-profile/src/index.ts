/**
 * Validation for the onboarding profile step — date of birth, gender, address.
 *
 * ## Why this is a shared package
 *
 * The onboarding gate is the harshest gate in the product: `ProtectedRoute`
 * redirects any customer whose `onboardingStep !== "COMPLETE"` to this one screen,
 * and every other authenticated route bounces them back. A customer who cannot
 * satisfy this form cannot use PulsePay at all.
 *
 * These rules existed in three states: the api-server enforced them, the mobile app
 * mirrored them with specific messages, and **the web app had no messages at all** —
 * it silently disabled its only button. A customer who tripped a rule they could not
 * see was left on a dead screen with no explanation. That is what this package fixes,
 * by giving all three clients one copy of the rules and one set of words for them.
 *
 * The server stays authoritative. The point of validating on the client is not to
 * replace it, but to avoid a round trip that returns something the customer cannot
 * act on — and, more importantly here, to be able to say WHICH field is wrong.
 */

/** The server's minimum street length (`onboarding.ts`), named so it is not a literal. */
export const MIN_STREET_LENGTH = 5;
export const MIN_AGE_YEARS = 18;
export const MAX_AGE_YEARS = 120;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Age in whole years on `asOf`, or null when the date is not a real calendar date. */
export function ageOn(dateOfBirth: string, asOf: Date): number | null {
  if (!ISO_DATE.test(dateOfBirth)) return null;

  const [y, m, d] = dateOfBirth.split('-').map(Number) as [number, number, number];
  const dob = new Date(Date.UTC(y, m - 1, d));

  // Reject a date the calendar rolled over, e.g. 2000-02-31 becoming 2 March.
  if (dob.getUTCFullYear() !== y || dob.getUTCMonth() !== m - 1 || dob.getUTCDate() !== d) {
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
  if (!ISO_DATE.test(dateOfBirth)) return 'Enter your date of birth as YYYY-MM-DD.';

  const age = ageOn(dateOfBirth, asOf);
  if (age === null) return 'That date does not exist. Check the day and month.';
  if (age < 0) return 'That date is in the future.';
  if (age < MIN_AGE_YEARS) {
    return `You must be at least ${MIN_AGE_YEARS} to open a PulsePay account.`;
  }
  if (age > MAX_AGE_YEARS) return 'Check your date of birth.';
  return null;
}

/**
 * Why a street address is not acceptable, or null.
 *
 * The length rule is stated in words because it is otherwise invisible: the server
 * rejects anything under five characters with "Enter your street address.", which
 * reads like "you left it blank" to someone who typed "No 5".
 */
export function validateStreet(street: string): string | null {
  if (!street.trim()) return 'Enter your street address.';
  if (street.trim().length < MIN_STREET_LENGTH) {
    return 'Enter the full street address, including the house number.';
  }
  return null;
}

export interface ProfileForm {
  dateOfBirth: string;
  gender: string;
  street: string;
  state: string;
  lga: string;
}

export type ProfileField = keyof ProfileForm;
export type ProfileErrors = Partial<Record<ProfileField, string>>;

/**
 * Every problem with the form, keyed by field.
 *
 * Returns ALL of them rather than stopping at the first, so a customer sees
 * everything outstanding in one pass instead of discovering fields one submit at a
 * time. `city` is absent deliberately: the server treats it as optional, and
 * requiring it would block customers in places that do not use one.
 */
export function validateProfile(form: ProfileForm, asOf: Date = new Date()): ProfileErrors {
  const errors: ProfileErrors = {};

  const dobProblem = validateDateOfBirth(form.dateOfBirth, asOf);
  if (dobProblem) errors.dateOfBirth = dobProblem;

  if (!form.gender) errors.gender = 'Select your gender.';

  const streetProblem = validateStreet(form.street);
  if (streetProblem) errors.street = streetProblem;

  if (!form.state) errors.state = 'Select your state.';
  if (!form.lga) errors.lga = 'Select your local government area.';

  return errors;
}

/** Whether the profile form may be submitted. */
export function isProfileComplete(form: ProfileForm, asOf: Date = new Date()): boolean {
  return Object.keys(validateProfile(form, asOf)).length === 0;
}

/**
 * A stored date of birth coerced to the `YYYY-MM-DD` an `<input type="date">` needs.
 *
 * Not defensive padding — a real hazard. `users.date_of_birth` is a free-text
 * `varchar`, and 9PSB return dates in more than one shape: `psb-waas.ts` documents
 * `"1997-05-05"` from a BVN lookup and `"09-04-1989"` from a NIN one, with an explicit
 * "do not assume one format". Any non-ISO value reaching the web form produced a
 * silent dead end — `<input type="date">` renders a non-ISO value as EMPTY, and the
 * submit predicate tested the same value against an ISO regex and failed. The customer
 * saw a blank date field, a dead button, and no message, on a screen they could not
 * leave.
 *
 * Returns '' when nothing sensible can be recovered, which puts the customer in front
 * of an empty field they can actually fill rather than a poisoned one they cannot.
 */
export function normaliseDateOfBirth(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';

  if (ISO_DATE.test(raw)) return raw;

  // An ISO timestamp — the shape a JSON-serialised Date arrives in.
  const isoPrefix = /^(\d{4}-\d{2}-\d{2})T/.exec(raw);
  if (isoPrefix) return isoPrefix[1]!;

  // dd-MM-yyyy or dd/MM/yyyy, which is what 9PSB's NIN lookup returns.
  const dmy = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(raw);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;

  return '';
}

/**
 * `min` and `max` for a native date input, so the picker itself cannot offer an
 * unacceptable date. Without a `min` the control happily offers the year 1200; without
 * a `max` it offers tomorrow, and the customer only learns after submitting.
 */
export function dateOfBirthBounds(asOf: Date = new Date()): { min: string; max: string } {
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const latest = new Date(
    Date.UTC(asOf.getUTCFullYear() - MIN_AGE_YEARS, asOf.getUTCMonth(), asOf.getUTCDate()),
  );
  const earliest = new Date(
    Date.UTC(asOf.getUTCFullYear() - MAX_AGE_YEARS, asOf.getUTCMonth(), asOf.getUTCDate()),
  );
  return { min: iso(earliest), max: iso(latest) };
}
