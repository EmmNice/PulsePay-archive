/**
 * Validation for the onboarding profile step: date of birth, gender, address.
 *
 * Shared by the api-server, web and mobile so all three apply the same rules and messages.
 * Customers cannot use PulsePay until this step is complete, so the client must say which field
 * is wrong. The server stays authoritative.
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
 * Short addresses get their own message, since the server's "Enter your street address." reads
 * as "left blank".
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
 * Every problem with the form, keyed by field, so the customer sees them all at once.
 *
 * `city` is optional on the server, so it is not checked.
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
 * `users.date_of_birth` is free text, and 9PSB return `"1997-05-05"` from a BVN lookup but
 * `"09-04-1989"` from a NIN lookup (see psb-waas.ts). A date input shows non-ISO values as empty.
 * Returns '' when nothing can be recovered, so the customer can fill the field in.
 */
export function normaliseDateOfBirth(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';

  if (ISO_DATE.test(raw)) return raw;

  // An ISO timestamp, as a JSON-serialised Date arrives.
  const isoPrefix = /^(\d{4}-\d{2}-\d{2})T/.exec(raw);
  if (isoPrefix) return isoPrefix[1]!;

  // dd-MM-yyyy or dd/MM/yyyy, which is what 9PSB's NIN lookup returns.
  const dmy = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(raw);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;

  return '';
}

/** `min` and `max` for a native date input, so the picker cannot offer an unacceptable date. */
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



// Wallet provisioning readiness: what 9PSB `open_wallet` needs, and what to say when it is missing.
// The server refuses on this list, the clients ask for it and the admin diagnostic reports it.
// Blocking fields are proven mandatory or must never be fabricated (KYC). Advisory fields are
// accepted empty by the provider today (sandbox, 2026-08-29), so they are recorded when absent
// but never invented.

/** The subset of a customer record that provisioning reads. */
export interface ProvisioningProfile {
  bvn?: string | null;
  dateOfBirth?: string | null;
  gender?: string | number | null;
  lastName?: string | null;
  firstName?: string | null;
  middleName?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  placeOfBirth?: string | null;
}

export type ProvisioningField = keyof ProvisioningProfile;

export interface ProvisioningRequirement {
  field: ProvisioningField;
  /**
   * `blocking`: refuse to provision without it.
   * `advisory`: provision, but record that it was missing.
   */
  severity: 'blocking' | 'advisory';
  /** What to tell the customer. Names what they must do, never the provider. */
  customerMessage: string;
  /** Why it blocks. For the operator and the audit trail, not the customer. */
  rationale: string;
  /**
   * Can the customer fix this on the onboarding profile form?
   *
   * Decides whether the dashboard may send them there. Email and BVN belong to signup and
   * identity verification. Some `buildOnboardingStatus` callers select only profile fields, so
   * only those can be checked reliably.
   */
  fixableInOnboarding: boolean;
}

/**
 * Everything `open_wallet` needs, in the order a customer would supply it.
 *
 * Keep aligned with `OpenWalletParams` in `api-server/src/psb-waas.ts`;
 * `psb-open-wallet-requirements.test.ts` fails if a required field is missing here.
 */
export const PROVISIONING_REQUIREMENTS: readonly ProvisioningRequirement[] = [
  {
    field: 'bvn',
    fixableInOnboarding: false,
    severity: 'blocking',
    customerMessage: 'Verify your BVN to open your account.',
    rationale:
      'The wallet is opened against a real BVN and the provider deduplicates on it. ' +
      'Without one there is no account to open.',
  },
  {
    field: 'dateOfBirth',
    fixableInOnboarding: true,
    severity: 'blocking',
    customerMessage: 'Add your date of birth in your profile.',
    rationale:
      'Provider-mandatory, and the format conversion throws rather than guessing — ' +
      'so an absent value fails opaquely at the provider boundary instead of here.',
  },
  {
    field: 'gender',
    fixableInOnboarding: true,
    severity: 'blocking',
    customerMessage: 'Select your gender in your profile.',
    rationale:
      'Proven mandatory: the provider answers "Gender can not be null". It cannot be ' +
      'inferred, and guessing would register a real person at a bank under a gender ' +
      'they did not give.',
  },
  {
    field: 'lastName',
    fixableInOnboarding: false,
    severity: 'blocking',
    customerMessage: 'Add your surname in your profile.',
    rationale:
      'The provider composes the account name from the name parts. An empty surname ' +
      'produces an account name that does not identify the holder.',
  },
  {
    field: 'firstName',
    fixableInOnboarding: false,
    severity: 'blocking',
    customerMessage: 'Add your first name in your profile.',
    rationale:
      "Supplies the provider's `otherNames`, which it combines with the surname to " +
      'compose the account name. With it empty the account name is a bare surname, so a ' +
      'sender doing a name enquiry cannot confirm they have the right person. Caught by ' +
      'the contract test rather than by hand — it was missing from this list on the first ' +
      'attempt.',
  },
  {
    field: 'phone',
    fixableInOnboarding: false,
    severity: 'blocking',
    customerMessage: 'Add and verify your phone number.',
    rationale:
      'Provider-mandatory and used to reach the customer about their account. Was ' +
      'coerced to "" on the retry paths, so a bank record could be opened with no ' +
      'contact number.',
  },
  {
    field: 'email',
    fixableInOnboarding: false,
    severity: 'blocking',
    customerMessage: 'Add and verify your email address.',
    rationale:
      'Was substituted with a synthetic <userId>@pulsepay.app when absent, creating a ' +
      'bank record against an address that does not exist and cannot receive a ' +
      'statement or a security notice. Never fabricate an identity field.',
  },
  {
    field: 'address',
    fixableInOnboarding: true,
    severity: 'advisory',
    customerMessage: 'Add your address in your profile.',
    rationale:
      'The provider currently accepts an empty address (proven by sandbox probe ' +
      '2026-08-29). Still recorded when missing: it is a KYC field, the customers it ' +
      'affects are the backfilled cohort with no address on file, and the provider ' +
      'could begin enforcing it.',
  },
  {
    field: 'placeOfBirth',
    fixableInOnboarding: true,
    severity: 'advisory',
    customerMessage: 'Add your place of birth in your profile.',
    rationale:
      'Typed required, but the provider accepts "" (same probe). Nothing in the ' +
      'codebase has ever written users.place_of_birth, so it is empty on every call — ' +
      'advisory rather than blocking precisely because making it blocking would stop ' +
      'every provisioning today over a field the provider does not ask for.',
  },
] as const;

export interface ProvisioningReadiness {
  /** True when nothing BLOCKING is missing. Advisory gaps do not prevent provisioning. */
  ready: boolean;
  /** Blocking fields that are absent. Provisioning must refuse while this is non-empty. */
  missing: ProvisioningRequirement[];
  /** Advisory fields that are absent. Worth recording, not worth refusing over. */
  incomplete: ProvisioningRequirement[];
}

/** Is there a usable value here? Whitespace-only is absent. */
function present(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  // Gender can be the number 0 (male), which `!v` would treat as absent.
  if (typeof v === 'number') return Number.isFinite(v);
  return String(v).trim().length > 0;
}

/**
 * Can this customer be provisioned, and if not, what exactly is missing?
 *
 * Checks stored values, not `onboardingStep`, because some customers were backfilled to
 * COMPLETE without a date of birth or address.
 */
export function checkProvisioningReadiness(
  profile: ProvisioningProfile,
  options: {
    /**
     * Restrict the check to the fields the onboarding form can fix, for callers holding only
     * profile fields or deciding whether to send the customer to that form.
     */
    only?: 'fixableInOnboarding';
  } = {},
): ProvisioningReadiness {
  const missing: ProvisioningRequirement[] = [];
  const incomplete: ProvisioningRequirement[] = [];

  for (const requirement of PROVISIONING_REQUIREMENTS) {
    if (options.only === 'fixableInOnboarding' && !requirement.fixableInOnboarding) continue;
    if (present(profile[requirement.field])) continue;
    if (requirement.severity === 'blocking') missing.push(requirement);
    else incomplete.push(requirement);
  }

  return { ready: missing.length === 0, missing, incomplete };
}

/** One sentence a customer can act on, listing every blocking gap at once. */
export function describeProvisioningGaps(readiness: ProvisioningReadiness): string {
  if (readiness.ready) return '';
  const messages = readiness.missing.map((m) => m.customerMessage);
  if (messages.length === 1) return messages[0];
  return `Before we can open your account: ${messages.join(' ')}`;
}
