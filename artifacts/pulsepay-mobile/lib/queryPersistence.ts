/**
 * Writing the query cache to disk, so a cold start paints real data instead of grey boxes.
 *
 * ## What this buys
 *
 * Without it, every launch begins with an empty cache: the dashboard can only show skeletons
 * until the network answers, which on a Nigerian mobile connection is the several seconds the
 * customer reported. With it, the last known balance, transactions and account number are on
 * screen in the first frame and revalidate behind.
 *
 * ## The part that is a security decision, not a performance one
 *
 * `lib/queryClient.ts` documents a real cross-customer leak: the QueryClient is a module
 * singleton that outlives sign-out, so without an explicit wipe customer A's account number
 * could render to customer B on a shared handset. Persisting that cache to disk makes the
 * same class of mistake survive a process restart — strictly worse, because now it outlives
 * the JS context that could have been killed to fix it.
 *
 * So the snapshot is defended twice, and both are required:
 *
 *   1. **It records the user id it was written for.** `readSnapshot` refuses a snapshot
 *      belonging to anyone else. A wipe that failed to run cannot become a leak.
 *   2. **It is deleted at every auth boundary**, by `clearQueryCacheForAuthChange`.
 *
 * Belt and braces on purpose: (2) is the mechanism, (1) is what makes a bug in (2) harmless.
 *
 * ## Why "stale" is a first-class output
 *
 * A hydrated balance is a fact about the past. Painting ₦50,000 from yesterday with no
 * indication that it has not been confirmed is the money-honesty failure this codebase keeps
 * coming back to. So hydration preserves each entry's ORIGINAL `dataUpdatedAt` rather than
 * stamping it as fresh: React Query then correctly sees it as stale, refetches immediately,
 * and the screen can say "updating" from `isFetching` until it has. Stamping them fresh would
 * suppress the refetch entirely and leave a stale figure sitting there looking live.
 *
 * ## Purity
 *
 * No `react-native` import and no AsyncStorage import — the caller supplies the two string
 * operations. That keeps the interesting parts (age policy, ownership check, which keys may be
 * written, what a corrupt snapshot does) unit-testable, which matters because every one of
 * them is a rule rather than plumbing.
 */
import { isPersistableKey } from './dashboardQueries';

/** Storage key. A compatibility surface: changing it silently orphans every device's cache. */
export const QUERY_SNAPSHOT_KEY = '@pulsepay_query_snapshot_v1';

/**
 * How old a snapshot may be and still be worth hydrating.
 *
 * Twelve hours. The figure is a compromise between two failure modes: too short and the
 * feature does nothing for somebody who opens the app once a day, which is most people; too
 * long and the first frame shows a balance from last week. Twelve hours means "you opened it
 * this morning" hydrates and "you opened it last Tuesday" does not.
 *
 * This is a floor on absurdity, not a freshness guarantee — the guarantee is the immediate
 * revalidation, and the `stale` flag while it runs.
 */
export const SNAPSHOT_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/** One cached query, flattened for storage. */
export interface SnapshotEntry {
  key: readonly string[];
  data: unknown;
  /** When the value was originally fetched. Preserved through a round trip; see above. */
  dataUpdatedAt: number;
}

export interface QuerySnapshot {
  /** Schema version, so a shape change is a miss rather than a crash. */
  version: 1;
  /** The customer this cache belongs to. Checked on read. */
  userId: string;
  savedAt: number;
  entries: SnapshotEntry[];
}

/** Why a snapshot was not used. Returned rather than logged so it can be asserted. */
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

/**
 * Select the cache entries worth writing.
 *
 * Filters on the allowlist in `dashboardQueries.ts` and drops anything with no data or no
 * timestamp. An entry with `undefined` data would hydrate as a "successful" empty response,
 * which is how a balance card comes to render ₦0.00 as fact.
 */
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

/**
 * Build the snapshot string, or null when there is nothing worth writing.
 *
 * Returns null rather than an empty snapshot so the caller can skip the write entirely — and
 * so an empty snapshot can never overwrite a useful one during, say, the moment right after a
 * cache clear.
 */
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
    /*
     * A response with a circular reference or a BigInt in it. Skipping the write is correct:
     * the cache is an optimisation and losing it costs a slower launch, while throwing here
     * would surface inside whatever triggered the save.
     */
    return null;
  }
}

/**
 * Validate and accept a stored snapshot, or say precisely why not.
 *
 * Every rejection is a normal outcome, not an error — a first launch, an upgrade, a different
 * customer, a device that sat in a drawer. The caller starts with an empty cache and the app
 * behaves exactly as it did before this feature existed.
 */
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
  /*
   * Bound to a local so the narrowing survives. `Number.isFinite(candidate.savedAt)` does not
   * narrow an optional property, and reading it as definitely-present afterwards is how a
   * corrupt snapshot would become a NaN age that passes every comparison.
   */
  const savedAt = candidate.savedAt;
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) {
    return { ok: false, reason: 'wrong-shape' };
  }
  if (!Array.isArray(candidate.entries)) return { ok: false, reason: 'wrong-shape' };

  /*
   * The ownership check. This is the defence that makes a missed wipe harmless rather than a
   * cross-customer leak, so it is deliberately an equality test on a required field — not a
   * "if both are present" convenience.
   */
  if (candidate.userId !== context.userId) return { ok: false, reason: 'different-user' };

  const maxAge = context.maxAgeMs ?? SNAPSHOT_MAX_AGE_MS;
  const age = context.now - savedAt;
  /*
   * `age < 0` — a snapshot from the future — is refused as too old. That happens when the
   * device clock moves backwards, and trusting it would mean an entry that never expires.
   */
  if (age < 0 || age > maxAge) return { ok: false, reason: 'too-old' };

  const entries = candidate.entries.filter(
    (e): e is SnapshotEntry =>
      !!e &&
      typeof e === 'object' &&
      Array.isArray((e as SnapshotEntry).key) &&
      (e as SnapshotEntry).key.every((p) => typeof p === 'string') &&
      /*
       * Re-checked on READ, not just on write. The allowlist can shrink between releases,
       * and a key that is no longer persistable must not hydrate just because an older
       * build put it on disk.
       */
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

/**
 * How old the hydrated data is, for the UI to disclose.
 *
 * Returned as milliseconds rather than a formatted string so the caller decides the wording;
 * `null` when nothing was hydrated, which must render as no claim at all rather than "0
 * seconds ago".
 */
export function snapshotAgeMs(
  snapshot: Pick<QuerySnapshot, 'savedAt'> | null,
  now: number,
): number | null {
  if (!snapshot) return null;
  const age = now - snapshot.savedAt;
  return age >= 0 ? age : null;
}
