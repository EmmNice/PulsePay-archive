import { PREFERENCE_KEYS, preferenceStore } from './secureStorage';
export { FIN_FRESH_THREAD_AFTER_MS, shouldStartFreshThreadAfterAbsence } from './finThreadPolicy';

export async function markFinAwaySince(now: number = Date.now()): Promise<void> {
  try {
    await preferenceStore.set(PREFERENCE_KEYS.finAwaySince, String(now));
  } catch {
  }
}

export async function consumeFinAwaySince(): Promise<number | null> {
  try {
    const raw = await preferenceStore.get(PREFERENCE_KEYS.finAwaySince);
    if (!raw) return null;
    await preferenceStore.remove(PREFERENCE_KEYS.finAwaySince);
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function markFinNeedsFreshThread(): Promise<void> {
  try {
    await preferenceStore.set(PREFERENCE_KEYS.finFreshThreadPending, '1');
  } catch {
  }
}

export async function consumeFinFreshThreadFlag(): Promise<boolean> {
  try {
    const pending = await preferenceStore.get(PREFERENCE_KEYS.finFreshThreadPending);
    if (pending !== '1') return false;
    await preferenceStore.remove(PREFERENCE_KEYS.finFreshThreadPending);
    return true;
  } catch {
    return false;
  }
}

export async function resetFinThreadIfFlagged(input: {
  post: () => Promise<unknown>;
  invalidate: () => Promise<unknown>;
}): Promise<boolean> {
  if (!(await consumeFinFreshThreadFlag())) return false;

  const started = await input.post().then(() => true).catch(() => false);

  if (started) {
    await input.invalidate().catch(() => {});
    notifyFinThreadReset();
  }
  return started;
}

type FinThreadResetListener = () => void;
const finThreadResetListeners = new Set<FinThreadResetListener>();

export function onFinThreadReset(listener: FinThreadResetListener): () => void {
  finThreadResetListeners.add(listener);
  return () => {
    finThreadResetListeners.delete(listener);
  };
}

export function notifyFinThreadReset(): void {
  finThreadResetListeners.forEach((fn) => {
    try {
      fn();
    } catch {
    }
  });
}
