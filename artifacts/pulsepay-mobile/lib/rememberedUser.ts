import { SECURE_KEYS, secureStore } from '@/lib/secureStorage';
import type { User } from '@/lib/types';

/**
 * The profile of whoever is signed in on this phone, kept so a slow network does not lock them out.
 *
 * On 2G/3G the session check at launch can take longer than the customer will wait, and before this
 * the app showed "Unable to load account" even though the session was fine. With this copy the app
 * opens straight away and checks the session behind the scenes. A rejected session still signs the
 * customer out the moment the server answers, and the app lock still applies as usual.
 *
 * Kept in the phone's secure storage (Keychain / Keystore), and removed together with the session
 * itself in `clearSession`, so it never outlives a sign-out.
 */
export const REMEMBERED_USER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** How long a launch waits for the server before opening from the remembered profile. */
export const REMEMBERED_LAUNCH_WAIT_MS = 3_000;

interface Stored {
  v: 1;
  savedAt: number;
  user: User;
}

export function parseRememberedUser(raw: string | null, now: number): User | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Stored>;
    if (parsed?.v !== 1 || typeof parsed.savedAt !== 'number') return null;
    if (now - parsed.savedAt > REMEMBERED_USER_MAX_AGE_MS || parsed.savedAt > now + 60_000) return null;
    const user = parsed.user;
    if (!user || typeof user !== 'object' || user.id == null || String(user.id) === '') return null;
    return user;
  } catch {
    return null;
  }
}

export async function readRememberedUser(now: number = Date.now()): Promise<User | null> {
  try {
    return parseRememberedUser(await secureStore.get(SECURE_KEYS.rememberedUser), now);
  } catch {
    return null;
  }
}

export async function rememberUser(user: User, now: number = Date.now()): Promise<void> {
  if (!user || user.id == null) return;
  const payload: Stored = { v: 1, savedAt: now, user };
  try {
    await secureStore.set(SECURE_KEYS.rememberedUser, JSON.stringify(payload));
  } catch {
    // Web has no secure storage, and a full keystore is not a reason to fail a sign-in.
  }
}

export async function forgetRememberedUser(): Promise<void> {
  try {
    await secureStore.remove(SECURE_KEYS.rememberedUser);
  } catch {}
}

/** True when `p` settles (either way) within `ms`. Never rejects. */
export function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    p.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

/** Waits between background session checks after opening from the remembered profile. */
export const BACKGROUND_SESSION_RETRY_MS: readonly number[] = [5_000, 10_000, 20_000, 30_000, 60_000, 60_000, 120_000];
