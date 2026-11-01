// Relative rather than `@/lib/...` so the generation guard can be unit-tested; the test runner has
// no `@/` alias.
import { SECURE_KEYS, secureStore } from './secureStorage';
import {
  type TokenPair,
  deserialiseTokenPair,
  serialiseTokenPair,
} from './tokenPolicy';
import { Platform } from 'react-native';

const isWeb = Platform.OS === 'web';
const storeOpts = { allowInsecureWebFallback: isWeb };

let cache: TokenPair | null | undefined = undefined;

/*
 * Bumped every time the pair is discarded. A refresh or enrolment that started before a sign-out
 * or account switch must not write the previous account's pair back, since the server prefers the
 * bearer token over the cookie. Writers pass the generation they started in, and a stale write is
 * dropped.
 */
let generation = 0;

export function tokenGeneration(): number {
  return generation;
}

export async function getTokenPair(): Promise<TokenPair | null> {
  if (cache !== undefined) return cache;
  try {
    const stored = await secureStore.get(SECURE_KEYS.bearerTokens, storeOpts);
    cache = deserialiseTokenPair(stored);
  } catch {
    cache = null;
  }
  return cache;
}

export async function getAccessToken(): Promise<string | null> {
  const pair = await getTokenPair();
  return pair?.accessToken ?? null;
}

/**
 * Store a pair. Resolves false and stores nothing when `startedInGeneration` is given and the pair
 * has been cleared since.
 */
export async function setTokenPair(
  pair: TokenPair,
  startedInGeneration?: number,
): Promise<boolean> {
  if (startedInGeneration !== undefined && startedInGeneration !== generation) return false;
  const writtenIn = generation;
  cache = pair;
  try {
    await secureStore.set(SECURE_KEYS.bearerTokens, serialiseTokenPair(pair), storeOpts);
  } catch {
  }
  /*
   * A clear that landed during the write wins; its remove may have finished first and left the
   * discarded pair on disk.
   */
  if (writtenIn !== generation) {
    try {
      await secureStore.remove(SECURE_KEYS.bearerTokens, storeOpts);
    } catch {
    }
    return false;
  }
  return true;
}

export async function clearTokenPair(): Promise<void> {
  generation += 1;
  cache = null;
  try {
    await secureStore.remove(SECURE_KEYS.bearerTokens, storeOpts);
  } catch {
  }
}

export function invalidateTokenCache(): void {
  cache = undefined;
}
