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

export function fullName(user: Pick<ProfileUserView, 'firstName' | 'middleName' | 'lastName'>): string {
  const name = [user.firstName, user.middleName, user.lastName]
    .map((p) => (p ?? '').trim())
    .filter(Boolean)
    .join(' ');
  return name || '—';
}

export function initials(user: Pick<ProfileUserView, 'firstName' | 'lastName'>): string {
  const a = (user.firstName ?? '').trim()[0] ?? '';
  const b = (user.lastName ?? '').trim()[0] ?? '';
  return (a + b || 'U').toUpperCase();
}

export const AVATAR_SEEDS = [
  'Felix', 'Zara', 'Marcus', 'Aisha', 'Kwame', 'Nina', 'Chidi', 'Amara',
  'Tunde', 'Fatima', 'Emeka', 'Ngozi', 'Seun', 'Kemi', 'Bolu', 'Ife',
  'Adaeze', 'Uche', 'Tobi', 'Sade', 'Yemi', 'Lola', 'Femi', 'Dayo',
];

/**
 * The preset avatar look: the same people as before, but calm. A plain smile and open eyes, natural
 * skin and hair colours, no novelty accessories. The library's defaults include winks, shouting
 * mouths, yellow skin and neon hair, which read as a joke on a bank account.
 */
export const AVATAR_STYLE_PARAMS = [
  'backgroundColor=b6e3f4,c0aede,d1d4f9,ffd5dc,ffdfbf',
  'radius=50',
  'mouth=smile,default',
  'eyes=default,happy',
  'eyebrows=default,defaultNatural',
  'skinColor=614335,d08b5b,ae5d29,edb98a,ffdbb4',
  'hairColor=2c1b18,4a312c,724133,a55728,b58143,d6b370,e8e1e1',
  'accessoriesProbability=0',
  'facialHairProbability=15',
].join('&');

export function dicebearAvatarUrl(seed: string): string {
  return `https://api.dicebear.com/9.x/avataaars/svg?seed=${encodeURIComponent(seed)}&${AVATAR_STYLE_PARAMS}`;
}

/**
 * Shows an avatar picked under the old look in the new one, without touching stored data: any
 * preset (dicebear avataaars) URL is rebuilt from its seed. Uploaded photos and anything else pass
 * through unchanged.
 */
export function standardAvatarUrl(url: string | null | undefined): string | null | undefined {
  if (!url || !url.startsWith('https://api.dicebear.com/') || !url.includes('/avataaars/')) return url;
  try {
    const seed = new URL(url).searchParams.get('seed');
    return seed ? dicebearAvatarUrl(seed) : url;
  } catch {
    return url;
  }
}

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
  changed: boolean;
}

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

export function memberSinceLabel(createdAt?: string): string | null {
  if (!createdAt) return null;
  const d = new Date(createdAt);
  if (Number.isNaN(d.getTime())) return null;
  return `PulsePay member since ${d.toLocaleDateString('en-NG', { month: 'long', year: 'numeric' })}`;
}
