import { beforeEach, describe, expect, it, vi } from 'vitest';

const values = new Map<string, string>();
const store = {
  get: vi.fn(async (key: string) => values.get(key) ?? null),
  set: vi.fn(async (key: string, value: string) => { values.set(key, value); }),
  remove: vi.fn(async (key: string) => { values.delete(key); }),
};

vi.mock('../secureStorage', () => ({
  PREFERENCE_KEYS: { activeCardIssuance: 'active-card-issuance' },
  preferenceStore: store,
}));

const storage = await import('../cardIssuanceStorage');

beforeEach(() => {
  values.clear();
  vi.clearAllMocks();
});

describe('card issuance resume storage', () => {
  it('round-trips only the opaque issuance id and currency', async () => {
    const value = { userId: 'user-a', issuanceId: 'f2612f24-89d6-4d2f-8a29-c40e4837ed9b', currency: 'USD' as const };
    await storage.saveActiveCardIssuance(value);
    expect(await storage.loadActiveCardIssuance('user-a')).toEqual(value);
    expect(values.get(storage.ACTIVE_CARD_ISSUANCE_KEY)).toBe(JSON.stringify(value));
  });

  it('removes malformed, corrupt, or cross-user state instead of crossing sessions', async () => {
    values.set(storage.ACTIVE_CARD_ISSUANCE_KEY, JSON.stringify({ userId: 'user-a', issuanceId: 42, currency: 'USD' }));
    await expect(storage.loadActiveCardIssuance('user-a')).resolves.toBeNull();
    expect(store.remove).toHaveBeenCalledWith(storage.ACTIVE_CARD_ISSUANCE_KEY);

    values.set(storage.ACTIVE_CARD_ISSUANCE_KEY, '{bad json');
    await expect(storage.loadActiveCardIssuance('user-a')).resolves.toBeNull();
    expect(values.has(storage.ACTIVE_CARD_ISSUANCE_KEY)).toBe(false);

    await storage.saveActiveCardIssuance({ userId: 'user-a', issuanceId: 'f2612f24-89d6-4d2f-8a29-c40e4837ed9b', currency: 'USD' });
    await expect(storage.loadActiveCardIssuance('user-b')).resolves.toBeNull();
    expect(values.has(storage.ACTIVE_CARD_ISSUANCE_KEY)).toBe(false);
  });

  it('clears durable tracking explicitly on financial settlement or logout', async () => {
    await storage.saveActiveCardIssuance({ userId: 'user-a', issuanceId: 'f2612f24-89d6-4d2f-8a29-c40e4837ed9b', currency: 'NGN' });
    await storage.clearActiveCardIssuance();
    expect(await storage.loadActiveCardIssuance('user-a')).toBeNull();
  });
});
