type SessionExpiredListener = () => void;

const listeners = new Set<SessionExpiredListener>();

let announced = false;

export function notifySessionExpired(): void {
  if (announced) return;
  announced = true;
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
    }
  });
}

export function sessionExpiryAnnounced(): boolean {
  return announced;
}

export function resetSessionExpiryLatch(): void {
  announced = false;
}

export function onSessionExpired(fn: SessionExpiredListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function __resetSessionExpiry(): void {
  listeners.clear();
  announced = false;
}
