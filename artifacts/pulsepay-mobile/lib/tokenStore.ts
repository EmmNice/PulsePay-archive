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

export async function setTokenPair(pair: TokenPair): Promise<void> {
  cache = pair;
  try {
    await secureStore.set(SECURE_KEYS.bearerTokens, serialiseTokenPair(pair), storeOpts);
  } catch {
  }
}

export async function clearTokenPair(): Promise<void> {
  cache = null;
  try {
    await secureStore.remove(SECURE_KEYS.bearerTokens, storeOpts);
  } catch {
  }
}

export function invalidateTokenCache(): void {
  cache = undefined;
}
