export const SESSION_COOKIE_NAMES = ['pulse_user_session', 'connect.sid'] as const;

function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractSessionCookie(setCookieHeader: string | null | undefined): string | null {
  const header = String(setCookieHeader ?? '');
  if (!header) return null;

  for (const name of SESSION_COOKIE_NAMES) {
    const match = header.match(new RegExp(`(?:^|[;,\\s])${escapeForRegExp(name)}=([^;,\\s]+)`));
    if (match?.[1]) return `${name}=${match[1]}`;
  }
  return null;
}

export function isKnownSessionCookie(stored: string | null | undefined): boolean {
  if (!stored) return false;
  return SESSION_COOKIE_NAMES.some((name) => stored.startsWith(`${name}=`));
}

/** A rolling response may update its cookie only if it belongs to the currently held session. */
export function mayPersistSessionCookie(
  requestSession: string | null,
  currentSession: string | null,
): boolean {
  return requestSession === currentSession;
}
