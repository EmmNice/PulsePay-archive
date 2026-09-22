/**
 * Where the bearer token pair lives on the handset.
 *
 * Thin on purpose: the decisions are in `lib/tokenPolicy.ts`, which is testable
 * because it imports no native module. This file is the Keychain/Keystore door and the
 * in-memory cache in front of it, and nothing else.
 *
 * ## Why there is a cache
 *
 * `apiFetch` needs the access token on EVERY request. On Android a secure-store read
 * is a JNI hop into the Keystore, so a screen that fires five queries on mount would
 * pay five serial Keystore reads before any of them left the device. The session
 * cookie is cached for exactly this reason and its docblock in `lib/api.ts` explains
 * why that is correct rather than merely faster; this is the same argument for the
 * value that replaces it.
 *
 * `undefined` = not yet read from storage; `null` = read and absent. The distinction
 * matters: without it, "no token" and "haven't looked" are the same value, and the
 * app would re-read the Keystore on every request of an unauthenticated session.
 */
import { SECURE_KEYS, secureStore } from '@/lib/secureStorage';
import {
  type TokenPair,
  deserialiseTokenPair,
  serialiseTokenPair,
} from '@/lib/tokenPolicy';
import { Platform } from 'react-native';

const isWeb = Platform.OS === 'web';
const storeOpts = { allowInsecureWebFallback: isWeb };

let cache: TokenPair | null | undefined = undefined;

/** The stored pair, or null. Cheap after the first call. */
export async function getTokenPair(): Promise<TokenPair | null> {
  if (cache !== undefined) return cache;
  try {
    const stored = await secureStore.get(SECURE_KEYS.bearerTokens, storeOpts);
    cache = deserialiseTokenPair(stored);
  } catch {
    /*
     * A Keystore that will not answer must not be able to break the app. Bearer auth
     * is an optimisation over the session cookie, so the honest degraded state is
     * "no bearer credential" and the cookie continues to serve. Cached as null so
     * one failure does not mean a failed read on every subsequent request.
     */
    cache = null;
  }
  return cache;
}

/** The access token to put on the wire, or null if there isn't a usable one. */
export async function getAccessToken(): Promise<string | null> {
  const pair = await getTokenPair();
  return pair?.accessToken ?? null;
}

/** Replace the stored pair. Cache is updated first so a concurrent read cannot lag. */
export async function setTokenPair(pair: TokenPair): Promise<void> {
  cache = pair;
  try {
    await secureStore.set(SECURE_KEYS.bearerTokens, serialiseTokenPair(pair), storeOpts);
  } catch {
    /*
     * The write failed but the pair is live in memory and works for this app run.
     * Throwing would fail whichever request happened to trigger the refresh, which is
     * a worse outcome than a credential that does not survive a restart.
     */
  }
}

/**
 * Forget the pair.
 *
 * Note what this does NOT do: it does not clear the device id or the request-signing
 * secret, and it does not touch app data. Recovering from a dead credential must not
 * cost the customer their local state — clearing storage wholesale is how "sign in
 * again" turns into "your app has been reset", and on this project that has already
 * happened once for a different reason, recorded in the rollback note at the time.
 */
export async function clearTokenPair(): Promise<void> {
  cache = null;
  try {
    await secureStore.remove(SECURE_KEYS.bearerTokens, storeOpts);
  } catch {
    /* Nothing to do — the in-memory copy is gone, which stops it being sent. */
  }
}

/**
 * Drop the cache without touching storage.
 *
 * For the case where another part of the app has written the key directly and this
 * module's copy is therefore stale. Not used on the ordinary paths, which all go
 * through `setTokenPair`.
 */
export function invalidateTokenCache(): void {
  cache = undefined;
}
