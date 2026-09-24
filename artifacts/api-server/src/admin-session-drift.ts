const DRIFT_RECORD_TTL_MS = 12 * 60 * 60 * 1000;

const DRIFT_MAX_ENTRIES = 2000;

const recorded = new Map<string, number>();

export function shouldRecordAdminIpDrift(
  userId: string,
  verifiedAt: number,
  observedIp: string,
  now: number = Date.now(),
): boolean {
  const key = `${userId}:${verifiedAt}:${observedIp}`;
  const last = recorded.get(key);
  if (last !== undefined && now - last < DRIFT_RECORD_TTL_MS) return false;

  if (recorded.size >= DRIFT_MAX_ENTRIES && last === undefined) {
    for (const [k, t] of recorded) {
      if (now - t >= DRIFT_RECORD_TTL_MS) recorded.delete(k);
    }
    if (recorded.size >= DRIFT_MAX_ENTRIES) {
      const oldest = recorded.keys().next().value;
      if (oldest !== undefined) recorded.delete(oldest);
    }
  }

  recorded.set(key, now);
  return true;
}

export function __resetAdminIpDriftCacheForTests(): void {
  recorded.clear();
}
