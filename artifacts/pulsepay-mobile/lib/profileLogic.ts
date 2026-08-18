/**
 * Profile presentation + validation — pure, no React Native imports.
 *
 * Mirrors the web customer app's Profile page: the customer's name is editable
 * only when support has granted a one-time `allowNameEdit`, the avatar can be a
 * DiceBear illustration or an uploaded photo, and everything else (email, phone,
 * date of birth, account number) is read-only. Phone is deliberately NOT editable
 * here, because the web app does not expose phone editing either.
 */

export interface ProfileUserView {
  firstName?: string;
  middleName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  dateOfBirth?: string;
  accountNumber?: string;
  profileImageUrl?: string | null;
  allowNameEdit?: boolean;
  kycTier?: number;
  createdAt?: string;
}

/** Full name from the three parts, blank parts dropped. */
export function fullName(user: Pick<ProfileUserView, 'firstName' | 'middleName' | 'lastName'>): string {
  const name = [user.firstName, user.middleName, user.lastName]
    .map((p) => (p ?? '').trim())
    .filter(Boolean)
    .join(' ');
  return name || '—';
}

/** Up to two initials for the avatar fallback. */
export function initials(user: Pick<ProfileUserView, 'firstName' | 'lastName'>): string {
  const a = (user.firstName ?? '').trim()[0] ?? '';
  const b = (user.lastName ?? '').trim()[0] ?? '';
  return (a + b || 'U').toUpperCase();
}

/**
 * The DiceBear avatar seeds offered in the picker — the same set the web app
 * uses, so a customer sees the same choices on both.
 */
export const AVATAR_SEEDS = [
  'Felix', 'Zara', 'Marcus', 'Aisha', 'Kwame', 'Nina', 'Chidi', 'Amara',
  'Tunde', 'Fatima', 'Emeka', 'Ngozi', 'Seun', 'Kemi', 'Bolu', 'Ife',
  'Adaeze', 'Uche', 'Tobi', 'Sade', 'Yemi', 'Lola', 'Femi', 'Dayo',
];

/** Build a DiceBear avatar URL for a seed (matches the web builder exactly). */
export function dicebearAvatarUrl(seed: string): string {
  return `https://api.dicebear.com/9.x/avataaars/svg?seed=${encodeURIComponent(seed)}&backgroundColor=b6e3f4,c0aede,d1d4f9,ffd5dc,ffdfbf&radius=50`;
}

/**
 * The server only accepts a DiceBear URL or a base64 data URL on the
 * avatar-url endpoint. Uploaded photos go through the multipart endpoint
 * instead; this guards the direct URL path so we never send one it will reject.
 */
export function isAllowedAvatarUrl(url: string): boolean {
  const u = (url ?? '').trim();
  return u.startsWith('data:') || u.startsWith('https://api.dicebear.com/');
}

export interface NameDraft {
  firstName: string;
  middleName?: string;
  lastName: string;
}

export interface NameDraftValidation {
  valid: boolean;
  errors: { firstName?: string; lastName?: string };
  /** True when the draft differs from the current stored name (trimmed). */
  changed: boolean;
}

/**
 * Validate a name edit. First and last name are required; the server accepts an
 * optional middle name. `current` lets the caller disable Save when nothing
 * actually changed.
 */
export function validateNameDraft(
  draft: NameDraft,
  current?: NameDraft,
): NameDraftValidation {
  const first = (draft.firstName ?? '').trim();
  const middle = (draft.middleName ?? '').trim();
  const last = (draft.lastName ?? '').trim();

  const errors: NameDraftValidation['errors'] = {};
  if (first.length < 1) errors.firstName = 'First name is required';
  else if (first.length > 60) errors.firstName = 'First name is too long';
  if (last.length < 1) errors.lastName = 'Last name is required';
  else if (last.length > 60) errors.lastName = 'Last name is too long';

  const changed = current
    ? first !== (current.firstName ?? '').trim() ||
      middle !== (current.middleName ?? '').trim() ||
      last !== (current.lastName ?? '').trim()
    : true;

  return { valid: Object.keys(errors).length === 0, errors, changed };
}

/** The trimmed payload for PATCH /api/auth/profile. */
export function buildNamePayload(draft: NameDraft): {
  firstName: string;
  middleName: string;
  lastName: string;
} {
  return {
    firstName: (draft.firstName ?? '').trim(),
    middleName: (draft.middleName ?? '').trim(),
    lastName: (draft.lastName ?? '').trim(),
  };
}

/** "member since" line, or null when there is no creation date. */
export function memberSinceLabel(createdAt?: string): string | null {
  if (!createdAt) return null;
  const d = new Date(createdAt);
  if (Number.isNaN(d.getTime())) return null;
  return `PulsePay member since ${d.toLocaleDateString('en-NG', { month: 'long', year: 'numeric' })}`;
}
