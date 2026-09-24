export const FIN_FRESH_THREAD_AFTER_MS = 30 * 60_000;

export function shouldStartFreshThreadAfterAbsence(
  awaySinceMs: number | null,
  now: number = Date.now(),
): boolean {
  if (awaySinceMs === null || !Number.isFinite(awaySinceMs)) return false;
  const away = now - awaySinceMs;
  if (away < 0) return false;
  return away >= FIN_FRESH_THREAD_AFTER_MS;
}
