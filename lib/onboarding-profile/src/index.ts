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



// ─────────────────────────────────────────────────────────────────────────────
// WALLET PROVISIONING READINESS
// ─────────────────────────────────────────────────────────────────────────────
//
// ## Why this exists
//
// A customer completed identity verification, and then received no account number,
// because `open_wallet` needs a GENDER and our form asked for it optionally. Nobody
// found out for weeks: the provider's rejection was rewritten into "please try again
// shortly" — advice that was guaranteed to fail — and the field the customer needed to
// fill in was never named to them or to support.
//
// Gender was one instance of a class. An audit of `OpenWalletParams` against what the
// clients actually collect found five more fields that could reach the provider empty or
// fabricated:
//
//   placeOfBirth  required by the provider's type, sent as "" on 100% of calls, and
//                 NEVER written to `users.place_of_birth` by anything in the codebase
//   address       collected and gated for new customers, but null for the cohort that
//                 predates staged onboarding and was backfilled to step COMPLETE — and
//                 the only preflight short-circuits on that step, so it cannot see them
//   phoneNo       required at signup, but coerced to "" on both retry paths
//   email         substituted with a SYNTHETIC `<userId>@pulsepay.app` when absent, so a
//                 bank record was created against an address that does not exist
//   lastName /    `|| ""` fallbacks
//   otherNames
//
// Each individually looks defensive. Together they mean the provider can be handed an
// incomplete KYC record and accept it — and a value the provider ACCEPTS is far more
// dangerous than one it rejects, because nothing then tells anyone the record is wrong.
//
// ## What this module is
//
// One list of what provisioning needs, with the words to say when something is missing.
// The server refuses on it, the clients ask for it, and the admin diagnostic reports it —
// so the three cannot disagree about what "ready" means, which is how gender slipped
// through in the first place.
//
// ## The empirical part, and why the two tiers differ
//
// `OpenWalletParams` types ten fields as required. That is our transcription of §3, not
// something the provider enforces uniformly — and on 2026-08-29 a sandbox probe proved
// the difference: `open_wallet` returned SUCCESS with `placeOfBirth: ""` and
// `address: ""`, while returning `"Gender can not be null"` for an absent gender.
//
// So the fields are split by EVIDENCE rather than by the type:
//
//   BLOCKING — proven mandatory, or fabricating a value would corrupt the bank's KYC
//              record. Provisioning refuses and names the field.
//   ADVISORY — the provider currently accepts an empty value. Sent when known, never
//              invented, and recorded when absent so the gap is visible if the provider
//              starts enforcing it.
//
// Making the advisory ones blocking would strand customers today over fields the
// provider does not ask for. Leaving the blocking ones unchecked is what caused the
// incident. The split is the point.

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
   * `blocking` — refuse to provision without it.
   * `advisory` — provision, but record that it was missing.
   */
  severity: 'blocking' | 'advisory';
  /** What to tell the CUSTOMER. Names the thing they must do, never the provider. */
  customerMessage: string;
  /** Why it blocks. For the operator and the audit trail, not the customer. */
  rationale: string;
  /**
   * Can the customer fix this on the ONBOARDING PROFILE form?
   *
   * This decides whether the dashboard may send them there. A missing date of birth is
   * fixable in that form; a missing email or BVN is not — those belong to signup and
   * identity verification, and routing someone to a form that does not contain the field
   * is the same dead end as offering a "Retry" that cannot succeed, just with an extra
   * step.
   *
   * It also keeps the dashboard honest about what it can see. `buildOnboardingStatus` is
   * handed whatever shape of user object a caller has, and some callers select narrowly —
   * so treating an absent `email` property as a missing email would send every customer
   * to onboarding. Only the profile fields are reliably on that row.
   */
  fixableInOnboarding: boolean;
}

/**
 * Everything `open_wallet` needs, in the order a customer would supply it.
 *
 * Keep this aligned with `OpenWalletParams` in `api-server/src/psb-waas.ts`.
 * `psb-open-wallet-requirements.test.ts` reads that interface and fails if a required
 * field is missing here — so a new provider requirement cannot be forgotten, which is
 * the specific way gender was missed.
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
  // A gender may legitimately arrive as the number 0 (male). `!v` would call that absent
  // and reject every male customer — the exact mistake this whole area has been prone to.
  if (typeof v === 'number') return Number.isFinite(v);
  return String(v).trim().length > 0;
}

/**
 * Can this customer be provisioned, and if not, what exactly is missing?
 *
 * Checks the STORED VALUES rather than an onboarding step. `onboardingStep === "COMPLETE"`
 * was the only preflight, and it cannot see the customers who were backfilled to COMPLETE
 * without a date of birth or address — so the check that was supposed to catch missing
 * data passed for precisely the cohort whose data was missing.
 */
export function checkProvisioningReadiness(
  profile: ProvisioningProfile,
  options: {
    /**
     * Restrict the check to the fields the onboarding form can fix.
     *
     * For callers that hold only the profile fields, or that are deciding whether to send
     * a customer to that form. Without it a caller with a partial user object would report
     * every field it did not select as missing.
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

/**
 * One sentence a customer can act on, listing every blocking gap at once.
 *
 * All of them, not the first: fixing one field only to be told about the next is the
 * experience that made the original bug feel like the product was broken rather than
 * incomplete.
 */
export function describeProvisioningGaps(readiness: ProvisioningReadiness): string {
  if (readiness.ready) return '';
  const messages = readiness.missing.map((m) => m.customerMessage);
  if (messages.length === 1) return messages[0];
  return `Before we can open your account: ${messages.join(' ')}`;
}
