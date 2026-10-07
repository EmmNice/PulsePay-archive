/*
 * Enter once, reuse everywhere.
 *
 * Registration ("About you") collects the date of birth, gender and home address. The BVN screen
 * and the Tier 2 upgrade used to ask for all of it again, typed from scratch. These helpers turn
 * what the account already holds into the shape each later form needs, so the customer is asked
 * only for what is genuinely new: the BVN itself and the phone on the BVN record (Tier 1); the
 * NIN, ID document, photo, nearest landmark and utility bill (Tier 2).
 *
 * Pure; no React Native imports.
 */
import { normaliseDateOfBirth } from '@workspace/onboarding-profile';

export interface RegistrationDetails {
  dateOfBirth?: string | null;
  gender?: string | null;
  phone?: string | null;
  streetAddress?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  lga?: string | null;
  postalCode?: string | null;
  placeOfBirth?: string | null;
}

/** 'male' | 'female' | '' from whatever casing or abbreviation the record holds. */
export function normaliseGender(value: string | null | undefined): 'male' | 'female' | '' {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'male' || v === 'm') return 'male';
  if (v === 'female' || v === 'f') return 'female';
  return '';
}

/** The date of birth and gender already on file, ready for the BVN request. */
export function identityOnFile(user: RegistrationDetails | null | undefined): {
  dateOfBirth: string;
  gender: 'male' | 'female' | '';
  complete: boolean;
} {
  const dateOfBirth = normaliseDateOfBirth(user?.dateOfBirth ?? '');
  const gender = normaliseGender(user?.gender);
  return { dateOfBirth, gender, complete: !!dateOfBirth && !!gender };
}

/**
 * A Nigerian mobile number in the local 11-digit form people know their BVN line by.
 * `+2348031234567` and `2348031234567` both become `08031234567`. Anything else is returned as
 * typed, digits only.
 */
export function localPhoneNumber(value: string | null | undefined): string {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 13 && digits.startsWith('234')) return `0${digits.slice(3)}`;
  if (digits.length === 10 && /^[789]/.test(digits)) return `0${digits}`;
  return digits;
}

/**
 * Split "12B Allen Avenue" into the house number and street name 9PSB's Tier 2 upgrade wants as
 * separate fields. Only a leading token containing a digit is taken as the house number
 * ("No. 5", "5", "12B", "Plot 4"); anything else stays whole in the street, with the house number
 * left for the customer to add.
 */
export function splitStreetAddress(street: string | null | undefined): {
  houseNumber: string;
  streetName: string;
} {
  const raw = String(street ?? '').trim().replace(/\s+/g, ' ');
  if (!raw) return { houseNumber: '', streetName: '' };
  const match = /^((?:no\.?|plot|house|block)\s*)?([0-9][0-9a-z/-]*)[,\s]+(.+)$/i.exec(raw);
  if (match) return { houseNumber: match[2]!, streetName: match[3]!.trim() };
  return { houseNumber: '', streetName: raw };
}

/**
 * Prefer the canonical registration street line. Older API responses exposed only the composed
 * display address, so remove trailing city/LGA/state components when they exactly match the saved
 * structured fields before splitting house and street.
 */
function registrationStreet(user: RegistrationDetails | null | undefined): string {
  const canonical = String(user?.streetAddress ?? '').trim();
  if (canonical) return canonical;

  const parts = String(user?.address ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const value of [user?.state, user?.lga, user?.city]) {
    const expected = String(value ?? '').trim().toLowerCase();
    if (expected && parts.at(-1)?.toLowerCase() === expected) parts.pop();
  }
  return parts.join(', ');
}

/** The Tier 2 address fields the account already holds. Missing ones come back empty. */
export function tier2AddressOnFile(user: RegistrationDetails | null | undefined): {
  houseNumber: string;
  streetName: string;
  city: string;
  state: string;
  lga: string;
  postalCode: string;
  placeOfBirth: string;
} {
  const { houseNumber, streetName } = splitStreetAddress(registrationStreet(user));
  return {
    houseNumber,
    streetName,
    city: String(user?.city ?? '').trim(),
    state: String(user?.state ?? '').trim(),
    lga: String(user?.lga ?? '').trim(),
    postalCode: String(user?.postalCode ?? '').trim(),
    placeOfBirth: String(user?.placeOfBirth ?? '').trim(),
  };
}
