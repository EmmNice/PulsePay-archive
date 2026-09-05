/**
 * Writing the query cache to disk — the rules that make it safe.
 *
 * ## Why this file is mostly about refusing
 *
 * `lib/queryClient.ts` documents a real cross-customer leak: the QueryClient is a module
 * singleton that outlives sign-out, so without an explicit wipe customer A's account number
 * could render to customer B on a shared handset. Persisting to disk makes that class of
 * mistake survive a process restart, which is strictly worse — the JS context can no longer be
 * killed to fix it.
 *
 * So the snapshot is defended twice and both are tested here: it records the user id it was
 * written for and is refused for anyone else, and it carries a maximum age. The DELETION at the
 * auth boundary is the other half, and lives in `dashboardWiring.test.ts` because it is a
 * wiring fact rather than a pure one.
 */
import { describe, it, expect } from 'vitest';

import {
  QUERY_SNAPSHOT_KEY,
  SNAPSHOT_MAX_AGE_MS,
  readSnapshot,
  selectPersistableEntries,
  serialiseSnapshot,
  snapshotAgeMs,
} from '../queryPersistence';

const NOW = 1_757_000_000_000;

function entry(key: string[], data: unknown = { balance: '19000.00' }, at = NOW - 60_000) {
  return { key, data, dataUpdatedAt: at };
}

function snapshotFor(userId: string, over: Partial<Record<string, unknown>> = {}): string {
  return JSON.stringify({
    version: 1,
    userId,
    savedAt: NOW - 60_000,
    entries: [entry(['wallet'])],
    ...over,
  });
}

describe('only allowlisted keys are written', () => {
  it('keeps the dashboard keys that are safe to remember', () => {
    const kept = selectPersistableEntries([
      entry(['wallet']),
      entry(['transactions'], []),
      entry(['onboarding-status'], {}),
      entry(['virtual-account'], {}),
    ]);
    expect(kept.map((e) => e.key.join('/'))).toEqual([
      'wallet',
      'transactions',
      'onboarding-status',
      'virtual-account',
    ]);
  });

  it('refuses keys whose staleness would mislead', () => {
    /*
     * Banners and the unread count are deliberately excluded. A campaign that ended overnight
     * must not paint from yesterday's disk snapshot, and a stale badge count is worse than a
     * late one — both are cheap to refetch and expensive to get wrong.
     */
    const kept = selectPersistableEntries([
      entry(['active-banners', 'home'], [{ id: 1 }]),
      entry(['notifications-unread-count'], { count: 4 }),
    ]);
    expect(kept).toEqual([]);
  });

  it('refuses anything not named at all', () => {
    // The default is NO. A new query becomes persistable by a deliberate edit, never by existing.
    expect(selectPersistableEntries([entry(['cards']), entry(['fin-conversation'])])).toEqual([]);
  });

  it('drops an entry with no data rather than storing a hole', () => {
    /*
     * An `undefined` payload would hydrate as a successful empty response — which is exactly
     * how a balance card comes to render ₦0.00 as fact.
     *
     * Constructed literally rather than through `entry()`: passing `undefined` to a parameter
     * with a default gets the DEFAULT, so the helper would quietly test the opposite thing.
     */
    expect(
      selectPersistableEntries([{ key: ['wallet'], data: undefined, dataUpdatedAt: NOW }]),
    ).toEqual([]);
    expect(
      selectPersistableEntries([{ key: ['wallet'], data: null, dataUpdatedAt: NOW }]),
    ).toEqual([]);
  });

  it('drops an entry with no usable timestamp', () => {
    // Without it the age check has nothing to work with and the entry would never expire.
    expect(selectPersistableEntries([entry(['wallet'], {}, 0)])).toEqual([]);
    expect(selectPersistableEntries([entry(['wallet'], {}, NaN)])).toEqual([]);
  });
});

describe('serialising', () => {
  it('returns null when there is nothing worth writing', () => {
    /*
     * Null and not an empty snapshot, so the caller skips the write — an empty snapshot
     * overwriting a useful one in the instant after a cache clear would turn the feature
     * against itself.
     */
    expect(serialiseSnapshot({ userId: 'u1', savedAt: NOW, entries: [] })).toBeNull();
    expect(
      serialiseSnapshot({ userId: 'u1', savedAt: NOW, entries: [entry(['cards'])] }),
    ).toBeNull();
  });

  it('refuses to write without an owner', () => {
    // An unowned snapshot is one the ownership check cannot defend.
    expect(serialiseSnapshot({ userId: '', savedAt: NOW, entries: [entry(['wallet'])] })).toBeNull();
  });

  it('survives a payload that cannot be stringified', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(
      serialiseSnapshot({ userId: 'u1', savedAt: NOW, entries: [entry(['wallet'], circular)] }),
    ).toBeNull();
  });

  it('round-trips', () => {
    const raw = serialiseSnapshot({ userId: 'u1', savedAt: NOW, entries: [entry(['wallet'])] });
    expect(raw).not.toBeNull();
    const result = readSnapshot(raw, { userId: 'u1', now: NOW });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.snapshot.entries[0].key).toEqual(['wallet']);
      expect(result.snapshot.entries[0].data).toEqual({ balance: '19000.00' });
    }
  });

  it('preserves the original fetch time, not the save time', () => {
    /*
     * Load-bearing. Hydrating with the original `dataUpdatedAt` is what makes the entry
     * correctly STALE on arrival, so React Query refetches immediately and the card can say it
     * is confirming. Stamping it fresh would suppress the refetch and leave this morning's
     * balance sitting there looking live.
     */
    const fetchedAt = NOW - 5 * 60_000;
    const raw = serialiseSnapshot({
      userId: 'u1',
      savedAt: NOW,
      entries: [entry(['wallet'], { balance: '1.00' }, fetchedAt)],
    });
    const result = readSnapshot(raw, { userId: 'u1', now: NOW });
    expect(result.ok && result.snapshot.entries[0].dataUpdatedAt).toBe(fetchedAt);
  });
});

describe('a snapshot belonging to someone else is refused', () => {
  it('rejects a different user', () => {
    /*
     * THE assertion in this file. This is the defence that turns a missed wipe from a
     * cross-customer data leak into a slower launch.
     */
    const result = readSnapshot(snapshotFor('customer-a'), { userId: 'customer-b', now: NOW });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe('different-user');
  });

  it('rejects a snapshot with no owner recorded', () => {
    expect(readSnapshot(snapshotFor(''), { userId: 'u1', now: NOW }).ok).toBe(false);
  });

  it('compares exactly, with no coercion', () => {
    // "3" and 3 must not be treated as the same customer by an accident of ==.
    expect(readSnapshot(snapshotFor('3'), { userId: '30', now: NOW }).ok).toBe(false);
  });
});

describe('age', () => {
  it('accepts a snapshot from this morning', () => {
    const raw = snapshotFor('u1', { savedAt: NOW - 2 * 60 * 60 * 1000 });
    expect(readSnapshot(raw, { userId: 'u1', now: NOW }).ok).toBe(true);
  });

  it('refuses one older than the ceiling', () => {
    const raw = snapshotFor('u1', { savedAt: NOW - SNAPSHOT_MAX_AGE_MS - 1 });
    const result = readSnapshot(raw, { userId: 'u1', now: NOW });
    expect(result.ok === false && result.reason).toBe('too-old');
  });

  it('refuses one from the future', () => {
    /*
     * A device clock that moved backwards. Trusting it would produce an entry that never
     * expires, which is the one thing an age ceiling exists to prevent.
     */
    const raw = snapshotFor('u1', { savedAt: NOW + 60_000 });
    const result = readSnapshot(raw, { userId: 'u1', now: NOW });
    expect(result.ok === false && result.reason).toBe('too-old');
  });

  it('reports the age for disclosure, and null for nothing', () => {
    expect(snapshotAgeMs({ savedAt: NOW - 60_000 }, NOW)).toBe(60_000);
    expect(snapshotAgeMs(null, NOW)).toBeNull();
    // A future timestamp yields no claim rather than a negative age.
    expect(snapshotAgeMs({ savedAt: NOW + 1 }, NOW)).toBeNull();
  });
});

describe('corrupt or foreign input is a miss, never a crash', () => {
  it.each([
    ['absent', null],
    ['absent', undefined],
    ['absent', ''],
    ['unparseable', 'not json'],
    ['unparseable', '{'],
    ['wrong-shape', '[]'],
    ['wrong-shape', 'null'],
    ['wrong-shape', '"a string"'],
  ] as const)('%s for %o', (reason, raw) => {
    const result = readSnapshot(raw, { userId: 'u1', now: NOW });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe(reason);
  });

  it('refuses a future schema version rather than guessing at it', () => {
    const result = readSnapshot(snapshotFor('u1', { version: 2 }), { userId: 'u1', now: NOW });
    expect(result.ok === false && result.reason).toBe('wrong-version');
  });

  it('refuses a snapshot with no usable savedAt', () => {
    for (const savedAt of [undefined, 'yesterday', NaN]) {
      const raw = JSON.stringify({
        version: 1,
        userId: 'u1',
        savedAt,
        entries: [entry(['wallet'])],
      });
      expect(readSnapshot(raw, { userId: 'u1', now: NOW }).ok).toBe(false);
    }
  });

  it('re-checks the allowlist on READ, not only on write', () => {
    /*
     * The allowlist can SHRINK between releases. A key an older build put on disk must not
     * hydrate just because it was persistable when it was written.
     */
    const raw = JSON.stringify({
      version: 1,
      userId: 'u1',
      savedAt: NOW - 60_000,
      entries: [entry(['notifications-unread-count'], { count: 9 })],
    });
    const result = readSnapshot(raw, { userId: 'u1', now: NOW });
    expect(result.ok).toBe(false);
  });

  it('drops malformed entries but keeps the good ones', () => {
    const raw = JSON.stringify({
      version: 1,
      userId: 'u1',
      savedAt: NOW - 60_000,
      entries: [
        entry(['wallet']),
        { key: 'not-an-array', data: {}, dataUpdatedAt: NOW },
        { key: ['transactions'], data: undefined, dataUpdatedAt: NOW },
        null,
      ],
    });
    const result = readSnapshot(raw, { userId: 'u1', now: NOW });
    expect(result.ok).toBe(true);
    expect(result.ok && result.snapshot.entries).toHaveLength(1);
  });
});

describe('the storage key', () => {
  it('is versioned and namespaced', () => {
    /*
     * A storage key is a compatibility surface — changing it orphans every device's cache, so
     * it carries its own version rather than being changed in place.
     */
    expect(QUERY_SNAPSHOT_KEY).toMatch(/^@pulsepay_/);
    expect(QUERY_SNAPSHOT_KEY).toMatch(/_v\d+$/);
  });
});
