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
    const kept = selectPersistableEntries([
      entry(['active-banners', 'home'], [{ id: 1 }]),
      entry(['notifications-unread-count'], { count: 4 }),
    ]);
    expect(kept).toEqual([]);
  });

  it('refuses anything not named at all', () => {
    expect(selectPersistableEntries([entry(['cards']), entry(['fin-conversation'])])).toEqual([]);
  });

  it('drops an entry with no data rather than storing a hole', () => {
    expect(
      selectPersistableEntries([{ key: ['wallet'], data: undefined, dataUpdatedAt: NOW }]),
    ).toEqual([]);
    expect(
      selectPersistableEntries([{ key: ['wallet'], data: null, dataUpdatedAt: NOW }]),
    ).toEqual([]);
  });

  it('drops an entry with no usable timestamp', () => {
    expect(selectPersistableEntries([entry(['wallet'], {}, 0)])).toEqual([]);
    expect(selectPersistableEntries([entry(['wallet'], {}, NaN)])).toEqual([]);
  });
});

describe('serialising', () => {
  it('returns null when there is nothing worth writing', () => {
    expect(serialiseSnapshot({ userId: 'u1', savedAt: NOW, entries: [] })).toBeNull();
    expect(
      serialiseSnapshot({ userId: 'u1', savedAt: NOW, entries: [entry(['cards'])] }),
    ).toBeNull();
  });

  it('refuses to write without an owner', () => {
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
    const result = readSnapshot(snapshotFor('customer-a'), { userId: 'customer-b', now: NOW });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe('different-user');
  });

  it('rejects a snapshot with no owner recorded', () => {
    expect(readSnapshot(snapshotFor(''), { userId: 'u1', now: NOW }).ok).toBe(false);
  });

  it('compares exactly, with no coercion', () => {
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
    const raw = snapshotFor('u1', { savedAt: NOW + 60_000 });
    const result = readSnapshot(raw, { userId: 'u1', now: NOW });
    expect(result.ok === false && result.reason).toBe('too-old');
  });

  it('reports the age for disclosure, and null for nothing', () => {
    expect(snapshotAgeMs({ savedAt: NOW - 60_000 }, NOW)).toBe(60_000);
    expect(snapshotAgeMs(null, NOW)).toBeNull();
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
    expect(QUERY_SNAPSHOT_KEY).toMatch(/^@pulsepay_/);
    expect(QUERY_SNAPSHOT_KEY).toMatch(/_v\d+$/);
  });
});
