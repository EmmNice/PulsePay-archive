import { QueryClient } from '@tanstack/react-query';
import { authCommitIsCurrent, authEpoch } from './authEpoch';

import { preferenceStore } from './secureStorage';
import {
  QUERY_SNAPSHOT_KEY,
  readSnapshot,
  serialiseSnapshot,
  snapshotAgeMs,
} from './queryPersistence';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30 * 1000,
      retry: 1,

      refetchInterval: 15 * 1000,
      refetchIntervalInBackground: false,
    },
  },
});

export async function hydrateQueryCache(
  userId: string | number,
  startedEpoch: number = authEpoch(),
): Promise<number | null> {
  const owner = String(userId ?? '');
  if (!owner) return null;
  try {
    const raw = await preferenceStore.get(QUERY_SNAPSHOT_KEY);
    const result = readSnapshot(raw, { userId: owner, now: Date.now() });
    if (!result.ok) {
      if (result.reason !== 'absent') {
        await preferenceStore.remove(QUERY_SNAPSHOT_KEY).catch(() => {});
      }
      return null;
    }

    for (const entry of result.snapshot.entries) {
      if (!authCommitIsCurrent(startedEpoch, owner)) return null;
      queryClient.setQueryData([...entry.key], entry.data, {
        updatedAt: entry.dataUpdatedAt,
      });
    }
    return snapshotAgeMs(result.snapshot, Date.now());
  } catch {
    return null;
  }
}

export async function saveQueryCache(
  userId: string | number,
  startedEpoch: number = authEpoch(),
): Promise<void> {
  const owner = String(userId ?? '');
  if (!owner) return;
  try {
    const entries = queryClient
      .getQueryCache()
      .getAll()
      .map((q) => ({
        key: q.queryKey as readonly unknown[],
        data: q.state.data,
        dataUpdatedAt: q.state.dataUpdatedAt,
      }));

    const payload = serialiseSnapshot({ userId: owner, savedAt: Date.now(), entries });
    if (payload && authCommitIsCurrent(startedEpoch, owner)) {
      await preferenceStore.set(QUERY_SNAPSHOT_KEY, payload);
    }
  } catch {
  }
}

export async function clearQueryCacheForAuthChange(): Promise<void> {
  await queryClient.cancelQueries();
  queryClient.clear();
  await preferenceStore.remove(QUERY_SNAPSHOT_KEY).catch(() => {});
}
