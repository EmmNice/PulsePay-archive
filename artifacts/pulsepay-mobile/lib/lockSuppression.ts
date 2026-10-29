let holders = 0;
const listeners = new Set<(suppressed: boolean) => void>();

function notify() {
  const suppressed = holders > 0;
  listeners.forEach((fn) => {
    try {
      fn(suppressed);
    } catch {
    }
  });
}

export function isLockSuppressed(): boolean {
  return holders > 0;
}

export function suppressAppLock(): () => void {
  holders += 1;
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders = Math.max(0, holders - 1);
    notify();
  };
}

export function onLockSuppressionChange(fn: (suppressed: boolean) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function __resetLockSuppression(): void {
  holders = 0;
  listeners.clear();
}

/** How long the lock stays off after the camera closes, while the app comes back to the front. */
export const RETURN_GRACE_MS = 3000;

/**
 * Runs something that leaves the app on purpose (the camera, the photo picker) without the app
 * lock treating it as the customer walking away. Released a moment after it returns.
 */
export async function withLockSuppressed<T>(fn: () => Promise<T>): Promise<T> {
  const release = suppressAppLock();
  try {
    return await fn();
  } finally {
    setTimeout(release, RETURN_GRACE_MS);
  }
}
