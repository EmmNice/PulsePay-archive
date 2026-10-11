import { PREFERENCE_KEYS, preferenceStore } from './secureStorage';

export interface PersistedCardIssuance {
  userId: string;
  issuanceId: string;
  currency: 'USD' | 'NGN';
}

export const ACTIVE_CARD_ISSUANCE_KEY = PREFERENCE_KEYS.activeCardIssuance;

export async function saveActiveCardIssuance(value: PersistedCardIssuance): Promise<void> {
  await preferenceStore.set(ACTIVE_CARD_ISSUANCE_KEY, JSON.stringify(value));
}

export async function loadActiveCardIssuance(expectedUserId: string): Promise<PersistedCardIssuance | null> {
  try {
    const raw = await preferenceStore.get(ACTIVE_CARD_ISSUANCE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<PersistedCardIssuance>;
    if (typeof value.userId !== 'string' || value.userId !== expectedUserId
      || typeof value.issuanceId !== 'string' || (value.currency !== 'USD' && value.currency !== 'NGN')) {
      await clearActiveCardIssuance();
      return null;
    }
    return { userId: value.userId, issuanceId: value.issuanceId, currency: value.currency };
  } catch {
    await clearActiveCardIssuance().catch(() => {});
    return null;
  }
}

export async function clearActiveCardIssuance(): Promise<void> {
  await preferenceStore.remove(ACTIVE_CARD_ISSUANCE_KEY);
}
