import { isStepUpRequired } from './authFailure';

export interface TokenPair {
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string;
  refreshTokenExpiresAt: number;
}

export const PROACTIVE_REFRESH_SKEW_MS = 60_000;

export function isAccessTokenUsable(pair: TokenPair | null, now: number = Date.now()): boolean {
  if (!pair?.accessToken) return false;
  return pair.accessTokenExpiresAt > now;
}

export function shouldRefreshAhead(pair: TokenPair | null, now: number = Date.now()): boolean {
  if (!pair?.refreshToken) return false;
  if (isRefreshTokenExpired(pair, now)) return false;
  if (!pair.accessToken) return true;
  return pair.accessTokenExpiresAt - now <= PROACTIVE_REFRESH_SKEW_MS;
}

export function isRefreshTokenExpired(pair: TokenPair | null, now: number = Date.now()): boolean {
  if (!pair?.refreshToken) return true;
  if (!Number.isFinite(pair.refreshTokenExpiresAt) || pair.refreshTokenExpiresAt <= 0) {
    return false;
  }
  return pair.refreshTokenExpiresAt <= now;
}

export function shouldAttemptRefresh(
  status: number | null,
  code: string | null,
  hasRefreshToken: boolean,
): boolean {
  if (!hasRefreshToken) return false;
  if (status !== 401) return false;
  return !isStepUpRequired({ status, code });
}

export function parseTokenPair(body: unknown, now: number = Date.now()): TokenPair | null {
  if (!body || typeof body !== 'object') return null;
  const raw = body as Record<string, unknown>;

  const accessToken = typeof raw.accessToken === 'string' ? raw.accessToken.trim() : '';
  const refreshToken = typeof raw.refreshToken === 'string' ? raw.refreshToken.trim() : '';
  if (!accessToken || !refreshToken) return null;

  return {
    accessToken,
    accessTokenExpiresAt: readExpiry(
      raw.accessTokenExpiresAt,
      raw.accessTokenExpiresInMs,
      now,
      0,
    ),
    refreshToken,
    refreshTokenExpiresAt: readExpiry(raw.refreshTokenExpiresAt, undefined, now, 0),
  };
}

function readExpiry(
  isoValue: unknown,
  durationMs: unknown,
  now: number,
  fallback: number,
): number {
  if (typeof isoValue === 'string') {
    const parsed = Date.parse(isoValue);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return now + durationMs;
  }
  return fallback;
}

export function serialiseTokenPair(pair: TokenPair): string {
  return JSON.stringify(pair);
}

export function deserialiseTokenPair(stored: string | null | undefined): TokenPair | null {
  if (!stored) return null;
  try {
    const parsed = JSON.parse(stored) as Record<string, unknown>;
    const accessToken = typeof parsed.accessToken === 'string' ? parsed.accessToken : '';
    const refreshToken = typeof parsed.refreshToken === 'string' ? parsed.refreshToken : '';
    if (!accessToken || !refreshToken) return null;
    return {
      accessToken,
      accessTokenExpiresAt: Number(parsed.accessTokenExpiresAt) || 0,
      refreshToken,
      refreshTokenExpiresAt: Number(parsed.refreshTokenExpiresAt) || 0,
    };
  } catch {
    return null;
  }
}
