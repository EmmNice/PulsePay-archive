import { isPersistableKey } from './dashboardQueries';

export const QUERY_SNAPSHOT_KEY = '@pulsepay_query_snapshot_v1';

export const SNAPSHOT_MAX_AGE_MS = 12 * 60 * 60 * 1000;

export interface SnapshotEntry {
  key: readonly string[];
  data: unknown;
  dataUpdatedAt: number;
}

export interface QuerySnapshot {
  version: 1;
  userId: string;
  savedAt: number;
  entries: SnapshotEntry[];
}

export type SnapshotRejection =
  | 'absent'
  | 'unparseable'
  | 'wrong-shape'
  | 'wrong-version'
  | 'different-user'
  | 'too-old';

export type SnapshotReadResult =
  | { ok: true; snapshot: QuerySnapshot }
  | { ok: false; reason: SnapshotRejection };

export function selectPersistableEntries(
  entries: readonly { key: readonly unknown[]; data: unknown; dataUpdatedAt: number }[],
): SnapshotEntry[] {
  const out: SnapshotEntry[] = [];
  for (const entry of entries) {
    if (!isPersistableKey(entry.key)) continue;
    if (entry.data === undefined || entry.data === null) continue;
    if (!Number.isFinite(entry.dataUpdatedAt) || entry.dataUpdatedAt <= 0) continue;
    out.push({
      key: entry.key as readonly string[],
      data: entry.data,
      dataUpdatedAt: entry.dataUpdatedAt,
    });
  }
  return out;
}

export function serialiseSnapshot(input: {
  userId: string;
  savedAt: number;
  entries: readonly { key: readonly unknown[]; data: unknown; dataUpdatedAt: number }[];
}): string | null {
  if (!input.userId) return null;
  const entries = selectPersistableEntries(input.entries);
  if (entries.length === 0) return null;

  const snapshot: QuerySnapshot = {
    version: 1,
    userId: input.userId,
    savedAt: input.savedAt,
    entries,
  };
  try {
    return JSON.stringify(snapshot);
  } catch {
    return null;
  }
}

export function readSnapshot(
  raw: string | null | undefined,
  context: { userId: string; now: number; maxAgeMs?: number },
): SnapshotReadResult {
  if (!raw) return { ok: false, reason: 'absent' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'unparseable' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'wrong-shape' };
  }
  const candidate = parsed as Partial<QuerySnapshot>;
  if (candidate.version !== 1) return { ok: false, reason: 'wrong-version' };
  if (typeof candidate.userId !== 'string' || !candidate.userId) {
    return { ok: false, reason: 'wrong-shape' };
  }
  const savedAt = candidate.savedAt;
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) {
    return { ok: false, reason: 'wrong-shape' };
  }
  if (!Array.isArray(candidate.entries)) return { ok: false, reason: 'wrong-shape' };

  if (candidate.userId !== context.userId) return { ok: false, reason: 'different-user' };

  const maxAge = context.maxAgeMs ?? SNAPSHOT_MAX_AGE_MS;
  const age = context.now - savedAt;
  if (age < 0 || age > maxAge) return { ok: false, reason: 'too-old' };

  const entries = candidate.entries.filter(
    (e): e is SnapshotEntry =>
      !!e &&
      typeof e === 'object' &&
      Array.isArray((e as SnapshotEntry).key) &&
      (e as SnapshotEntry).key.every((p) => typeof p === 'string') &&
      isPersistableKey((e as SnapshotEntry).key) &&
      (e as SnapshotEntry).data !== undefined &&
      (e as SnapshotEntry).data !== null &&
      Number.isFinite((e as SnapshotEntry).dataUpdatedAt),
  );

  if (entries.length === 0) return { ok: false, reason: 'wrong-shape' };

  return {
    ok: true,
    snapshot: {
      version: 1,
      userId: candidate.userId,
      savedAt,
      entries,
    },
  };
}

export function snapshotAgeMs(
  snapshot: Pick<QuerySnapshot, 'savedAt'> | null,
  now: number,
): number | null {
  if (!snapshot) return null;
  const age = now - snapshot.savedAt;
  return age >= 0 ? age : null;
}
