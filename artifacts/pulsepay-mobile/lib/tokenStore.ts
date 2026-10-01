// Relative rather than `@/lib/...` so the generation guard below can be unit-tested; the
// test runner has no `@/` alias.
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
 * Bumped every time the pair is discarded.
 *
 * A refresh or an enrolment is a network round trip, and the pair it eventually writes
 * belongs to whoever was signed in when it STARTED. If the customer signs out, or signs in
 * to a different account, while one is in flight, an unconditional write would put the
 * previous account's pair back after it had been cleared — and the server prefers the
 * bearer token over the cookie, so every request after that would authenticate as the
 * previous account. Writers that started before a clear pass the generation they started
 * in, and their write is dropped when it no longer matches.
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
 * Store a pair. Resolves false, and stores nothing, when `startedInGeneration` is given and
 * the pair has been cleared since — see `generation` above.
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
   * A clear that landed while the write was in progress wins. Its own remove may have
   * completed before this write did, which would leave the discarded pair on disk for the
   * next launch to read back.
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
