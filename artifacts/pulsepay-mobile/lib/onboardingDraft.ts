/*
 * The "About you" form, kept on the handset until it is submitted.
 *
 * Everything a customer has SUBMITTED lives on the server and is read back from there
 * (`/api/onboarding/status`), so it survives anything. This covers the gap before submission:
 * a customer who fills in half the form and loses signal, or whose phone kills the app while
 * they look for their postcode, used to come back to an empty form.
 *
 * Kept in the hardware-backed secure store, not AsyncStorage, because it is a date of birth and
 * a home address. Bound to the account it was typed for: it is never offered to anyone else on
 * the same phone, it is deleted as soon as a different account opens the form, and it is
 * deleted on submit. It deliberately survives sign-out, because "sign out and finish later" is
 * exactly when it is needed. A draft can never sign anyone in or mark anything complete: the
 * server decides that, from what it was actually sent.
 */
import { Platform } from 'react-native';
import { secureStore } from './secureStorage';

export const ONBOARDING_DRAFT_KEY = 'pulsepay_onboarding_draft';

/** A draft older than this is treated as abandoned. */
export const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface ProfileDraft {
  dateOfBirth?: string;
  gender?: string;
  street?: string;
  city?: string;
  postalCode?: string;
  state?: string;
  lga?: string;
}

const FIELDS: (keyof ProfileDraft)[] = ['dateOfBirth', 'gender', 'street', 'city', 'postalCode', 'state', 'lga'];

export function serialiseDraft(userId: string | number, draft: ProfileDraft, now = Date.now()): string {
  const fields: ProfileDraft = {};
  for (const key of FIELDS) {
    const value = draft[key];
    if (typeof value === 'string' && value.trim()) fields[key] = value.slice(0, 200);
  }
  return JSON.stringify({ v: 1, userId: String(userId), savedAt: now, fields });
}

/** The draft for `userId`, or null if there is none, it is someone else's, stale, or corrupt. */
export function readDraft(
  raw: string | null | undefined,
  userId: string | number,
  now = Date.now(),
): ProfileDraft | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { v?: number; userId?: string; savedAt?: number; fields?: ProfileDraft };
    if (parsed?.v !== 1 || parsed.userId !== String(userId)) return null;
    if (typeof parsed.savedAt !== 'number' || now - parsed.savedAt > DRAFT_MAX_AGE_MS) return null;
    const out: ProfileDraft = {};
    for (const key of FIELDS) {
      const value = parsed.fields?.[key];
      if (typeof value === 'string' && value) out[key] = value;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * What the form opens with: the server's value wherever it has one, the draft only to fill
 * gaps. The server is the record; a draft must never overwrite something already submitted.
 */
export function mergeDraft(server: ProfileDraft, draft: ProfileDraft | null): ProfileDraft {
  const merged: ProfileDraft = { ...server };
  if (!draft) return merged;
  for (const key of FIELDS) {
    if (!merged[key] && draft[key]) merged[key] = draft[key];
  }
  // An LGA only means something inside its state.
  if (draft.lga && merged.lga === draft.lga && merged.state !== draft.state) delete merged.lga;
  return merged;
}

const opts = { allowInsecureWebFallback: Platform.OS === 'web' };

export async function loadProfileDraft(userId: string | number): Promise<ProfileDraft | null> {
  try {
    const raw = await secureStore.get(ONBOARDING_DRAFT_KEY, opts);
    const draft = readDraft(raw, userId);
    // Someone else's, stale or unreadable: it will never be offered, so it is not kept either.
    if (raw && !draft) await secureStore.remove(ONBOARDING_DRAFT_KEY, opts);
    return draft;
  } catch {
    return null;
  }
}

export async function saveProfileDraft(userId: string | number, draft: ProfileDraft): Promise<void> {
  try {
    await secureStore.set(ONBOARDING_DRAFT_KEY, serialiseDraft(userId, draft), opts);
  } catch {
    /* A draft is a convenience; failing to keep one must not interrupt the form. */
  }
}

export async function clearProfileDraft(): Promise<void> {
  try {
    await secureStore.remove(ONBOARDING_DRAFT_KEY, opts);
  } catch {
    /* nothing to do */
  }
}
