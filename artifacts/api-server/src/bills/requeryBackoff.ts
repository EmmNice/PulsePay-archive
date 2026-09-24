export const REQUERY_BASE_MS = 2 * 60 * 1000;

export const REQUERY_MAX_MS = 6 * 60 * 60 * 1000;

export function requeryBackoffMs(attempts: number | null | undefined): number {
  const n = Number(attempts);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const exponent = Math.min(Math.floor(n) - 1, 32);
  return Math.min(REQUERY_BASE_MS * 2 ** exponent, REQUERY_MAX_MS);
}

export function isRequeryDue(
  row: { lastRequeryAt: Date | string | null; requeryAttempts?: number | null },
  now: number = Date.now(),
): boolean {
  if (!row.lastRequeryAt) return true;
  const last = new Date(row.lastRequeryAt).getTime();
  if (!Number.isFinite(last)) return true;
  return now - last >= requeryBackoffMs(row.requeryAttempts);
}

export function describeBackoff(row: {
  lastRequeryAt: Date | string | null;
  requeryAttempts?: number | null;
}): string {
  const waitMs = requeryBackoffMs(row.requeryAttempts);
  const mins = Math.round(waitMs / 60000);
  return `${row.requeryAttempts ?? 0} attempt(s), next in ${mins}m`;
}
