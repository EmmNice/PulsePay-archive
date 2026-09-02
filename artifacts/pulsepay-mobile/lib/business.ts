/**
 * Business (KYB) onboarding logic, kept out of the screens so it can be tested.
 *
 * Pure — no react-native imports — which is the point: the rules that decide
 * whether an application will be accepted are worth pinning, and they are
 * invisible inside a component tree.
 *
 * ## These rules deliberately mirror the server's
 *
 * The server is the authority and validates everything again. This copy exists so
 * a customer is told "Director 2 needs a valid email" while they are still
 * looking at the field, rather than after a round trip. Where the two could drift
 * the server wins — and the server's messages are surfaced verbatim when it
 * rejects something, rather than being replaced with a local guess.
 *
 * ## Why there is no draft persistence here
 *
 * Directors carry BVNs. The individual KYC flow is explicit that identity numbers
 * are not held on the device so a resumed verification never re-sends them, and a
 * KYB draft in AsyncStorage would be a worse version of the same problem —
 * several people's BVNs, at rest, indefinitely. The draft lives in memory for the
 * duration of the flow and is gone when the customer leaves it. Losing a
 * half-filled form is a smaller harm than storing other people's identity numbers
 * on a phone.
 */

/** 9PSB accept free text for `industrialSector`; they publish no enumeration. */
export const INDUSTRIAL_SECTORS = [
  'Agriculture',
  'Automotive',
  'Construction',
  'Consulting',
  'Education',
  'Entertainment',
  'Fashion & Retail',
  'Financial Services',
  'Food & Beverage',
  'Healthcare',
  'Hospitality',
  'Logistics & Transport',
  'Manufacturing',
  'Media & Advertising',
  'Oil & Gas',
  'Professional Services',
  'Real Estate',
  'Technology',
  'Telecommunications',
  'Wholesale Trade',
  'Other',
] as const;

/** Matches the `business_type` values the schema comments document. */
export const BUSINESS_TYPES = [
  { value: 'BN', label: 'Business Name (Enterprise)' },
  { value: 'LTD', label: 'Private Limited Company (Ltd)' },
  { value: 'PLC', label: 'Public Limited Company (Plc)' },
  { value: 'NGO', label: 'NGO / Non-profit' },
  { value: 'OTHER', label: 'Other' },
] as const;

/**
 * The document kinds the server accepts, with the copy a customer understands.
 *
 * `required` drives the nudge on the hub, not a hard block: a compliance reviewer
 * can ask for anything else through `reviewNote`, and refusing to submit without
 * a MEMART would stop a sole trader who does not have one from applying at all.
 */
export const DOCUMENT_KINDS = [
  { kind: 'CAC_CERTIFICATE', label: 'CAC certificate', hint: 'Your certificate of incorporation or registration', required: true },
  { kind: 'TIN_CERTIFICATE', label: 'TIN certificate', hint: 'From FIRS, showing your Tax Identification Number', required: true },
  { kind: 'MEMART', label: 'MEMART', hint: 'Memorandum and articles of association', required: false },
  { kind: 'BOARD_RESOLUTION', label: 'Board resolution', hint: 'Authorising the account to be opened', required: false },
  { kind: 'UTILITY_BILL', label: 'Utility bill', hint: 'Proof of your business address, within 3 months', required: false },
  { kind: 'SCUML_CERTIFICATE', label: 'SCUML certificate', hint: 'Only if your business is designated non-financial', required: false },
  { kind: 'OTHER', label: 'Something else', hint: 'Anything else compliance asked you for', required: false },
] as const;

export interface DirectorDraft {
  firstName: string;
  lastName: string;
  otherNames?: string;
  address: string;
  gender: string;
  dateOfBirth: string;
  email: string;
  phoneNo: string;
  bankVerificationNumber: string;
  role?: string;
}

export interface BusinessDraft {
  businessName: string;
  registrationNumber: string;
  tin: string;
  businessType: string;
  incorporationDate: string;
  businessAddress: string;
  businessEmail: string;
  businessPhone: string;
  industrialSector: string;
  contactPersonFirstName: string;
  contactPersonLastName: string;
  directors: DirectorDraft[];
}

export function emptyBusinessDraft(): BusinessDraft {
  return {
    businessName: '',
    registrationNumber: '',
    tin: '',
    businessType: '',
    incorporationDate: '',
    businessAddress: '',
    businessEmail: '',
    businessPhone: '',
    industrialSector: '',
    contactPersonFirstName: '',
    contactPersonLastName: '',
    directors: [],
  };
}

export interface FieldError {
  field: string;
  message: string;
}

const t = (v: unknown) => String(v ?? '').trim();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Nigerian mobile numbers are 10 national digits, however they are written. */
export function isValidNigerianPhone(phone: string): boolean {
  const digits = t(phone).replace(/\D/g, '');
  const national = digits.startsWith('234')
    ? digits.slice(3)
    : digits.startsWith('0')
      ? digits.slice(1)
      : digits;
  return national.length === 10;
}

/**
 * A date of birth or incorporation date, PARSED rather than pattern-matched.
 *
 * A regex only proves the string looks like a date — `9999-99-99` satisfies one,
 * and `2000-02-31` silently becomes 2 March with a naive `new Date`. Returns the
 * canonical `YYYY-MM-DD` or null.
 */
export function normaliseDateInput(value: string): string | null {
  const raw = t(value).replace(/\//g, '-');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const d = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  if (d.toISOString().slice(0, 10) !== raw) return null;
  return raw;
}

/** Age in whole years, for the director 18+ rule. */
function yearsSince(iso: string): number {
  return (Date.now() - new Date(`${iso}T00:00:00Z`).getTime()) / (365.25 * 24 * 60 * 60 * 1000);
}

/**
 * Validate the company half of the draft.
 *
 * Returns the FIRST error only. A form that lights up eight fields at once reads
 * as a wall of failure; one clear next thing is easier to act on, and the fields
 * are in the order they appear on screen so the customer is always sent
 * backwards, never forwards.
 */
export function validateCompanyDetails(draft: BusinessDraft): FieldError | null {
  if (!t(draft.businessName)) {
    return { field: 'businessName', message: 'Enter your registered business name.' };
  }
  if (!t(draft.registrationNumber)) {
    return { field: 'registrationNumber', message: 'Enter your CAC registration number.' };
  }
  if (!t(draft.tin)) {
    /*
     * Required, not optional. 9PSB key corporate status lookups on the TIN and QR
     * merchant registration binds it, so an application without one is approved
     * and then dead-ends at both.
     */
    return { field: 'tin', message: 'Enter your Tax Identification Number (TIN).' };
  }
  if (!t(draft.businessType)) {
    return { field: 'businessType', message: 'Select your business type.' };
  }
  if (!t(draft.industrialSector)) {
    return { field: 'industrialSector', message: 'Select the industry you operate in.' };
  }
  if (!t(draft.businessAddress)) {
    return { field: 'businessAddress', message: 'Enter your business address.' };
  }
  if (!EMAIL_RE.test(t(draft.businessEmail))) {
    return { field: 'businessEmail', message: 'Enter a valid business email address.' };
  }
  if (!isValidNigerianPhone(draft.businessPhone)) {
    return { field: 'businessPhone', message: 'Enter a valid Nigerian phone number for the business.' };
  }
  if (!t(draft.contactPersonFirstName) || !t(draft.contactPersonLastName)) {
    return { field: 'contactPerson', message: 'Enter the first and last name of the contact person.' };
  }
  if (t(draft.incorporationDate) && !normaliseDateInput(draft.incorporationDate)) {
    // Optional, but if given it must be real.
    return { field: 'incorporationDate', message: 'Enter a valid registration date (YYYY/MM/DD).' };
  }
  return null;
}

/**
 * Validate one director against the fields 9PSB mark mandatory.
 *
 * All of firstName, lastName, address, gender, dateOfBirth, email, phoneNo and
 * bankVerificationNumber are required on their `CorporateMember`. Their rejection
 * for a missing one is a generic "Validation failed" naming no field, so catching
 * it here is the difference between a fixable form and an unexplained refusal
 * days later.
 */
export function validateDirector(d: DirectorDraft): FieldError | null {
  if (!t(d.firstName)) return { field: 'firstName', message: 'Enter their first name.' };
  if (!t(d.lastName)) return { field: 'lastName', message: 'Enter their last name.' };
  if (!t(d.gender)) return { field: 'gender', message: 'Select male or female.' };

  const dob = normaliseDateInput(d.dateOfBirth);
  if (!dob) return { field: 'dateOfBirth', message: 'Enter a valid date of birth (YYYY/MM/DD).' };
  if (yearsSince(dob) < 18) return { field: 'dateOfBirth', message: 'A director must be at least 18.' };
  if (yearsSince(dob) > 100) return { field: 'dateOfBirth', message: 'Check this date of birth.' };

  if (!t(d.address)) return { field: 'address', message: 'Enter their address.' };
  if (!EMAIL_RE.test(t(d.email))) return { field: 'email', message: 'Enter a valid email address.' };
  if (!isValidNigerianPhone(d.phoneNo)) {
    return { field: 'phoneNo', message: 'Enter a valid Nigerian phone number.' };
  }
  if (t(d.bankVerificationNumber).replace(/\D/g, '').length !== 11) {
    return { field: 'bankVerificationNumber', message: 'A BVN is 11 digits.' };
  }
  return null;
}

/**
 * Whether the whole draft can be submitted, and what is missing if not.
 *
 * Duplicate BVNs are checked here rather than per-director because the clash only
 * exists between entries — and it is almost always a copy-paste while filling in
 * the second director, which 9PSB would reject for the whole bundle without
 * saying which two collided.
 */
export function validateDraft(draft: BusinessDraft): FieldError | null {
  const company = validateCompanyDetails(draft);
  if (company) return company;

  if (draft.directors.length === 0) {
    return { field: 'directors', message: 'Add at least one director.' };
  }
  for (let i = 0; i < draft.directors.length; i++) {
    const err = validateDirector(draft.directors[i]);
    if (err) return { field: `directors.${i}.${err.field}`, message: `Director ${i + 1}: ${err.message}` };
  }
  const bvns = draft.directors.map((d) => t(d.bankVerificationNumber).replace(/\D/g, ''));
  const dupe = bvns.findIndex((b, i) => bvns.indexOf(b) !== i);
  if (dupe > -1) {
    return {
      field: `directors.${dupe}.bankVerificationNumber`,
      message: `Director ${dupe + 1}: this BVN is already used by another director.`,
    };
  }
  return null;
}

export type BusinessStatus = 'PENDING' | 'UNDER_REVIEW' | 'APPROVED' | 'REJECTED' | string;

/**
 * What to tell the customer about an application's state.
 *
 * `canResubmit` is only true for a rejection: an approved business has nothing to
 * resubmit, and one under review would be starting a second application while the
 * first is still open, which the server refuses with a 409.
 */
export function statusCopy(status: BusinessStatus, reviewNote?: string | null): {
  title: string;
  body: string;
  tone: 'pending' | 'success' | 'error';
  canResubmit: boolean;
} {
  switch (status) {
    case 'APPROVED':
      return {
        title: 'Your business is verified',
        body: 'Your business limits are active and you can set up QR payments.',
        tone: 'success',
        canResubmit: false,
      };
    case 'REJECTED':
      return {
        title: 'We could not verify your business',
        body:
          reviewNote?.trim() ||
          'Our compliance team could not approve this application. Contact support and we will tell you what is needed.',
        tone: 'error',
        canResubmit: true,
      };
    case 'UNDER_REVIEW':
      return {
        title: 'Under review',
        body: 'Our compliance team is checking your documents. We will email you the outcome.',
        tone: 'pending',
        canResubmit: false,
      };
    default:
      return {
        title: 'Submitted',
        body: 'We have your application. Compliance review usually takes 1–2 business days, and we will email you.',
        tone: 'pending',
        canResubmit: false,
      };
  }
}

/** Which document kinds are still missing, for the nudge on the hub. */
export function missingRequiredDocuments(uploaded: { kind: string }[]): string[] {
  const have = new Set(uploaded.map((d) => String(d.kind ?? '').toUpperCase()));
  return DOCUMENT_KINDS.filter((d) => d.required && !have.has(d.kind)).map((d) => d.label);
}

/** "Ada Okafor" — for a director row, without trailing spaces when a part is blank. */
export function directorName(d: { firstName?: string; lastName?: string; otherNames?: string }): string {
  return [d.firstName, d.otherNames, d.lastName].map((p) => t(p)).filter(Boolean).join(' ');
}
