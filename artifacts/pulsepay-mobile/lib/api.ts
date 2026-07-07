import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

export const API_BASE =
  process.env.EXPO_PUBLIC_API_URL || 'https://pulsepay.com.ng';

const COOKIE_KEY = 'pulsepay_session';
const DEVICE_ID_KEY = 'pulsepay_device_id';

// ---------------------------------------------------------------------------
// Platform-aware storage (SecureStore on native, AsyncStorage on web)
// ---------------------------------------------------------------------------
const storage = {
  async get(key: string): Promise<string | null> {
    if (Platform.OS === 'web') {
      return AsyncStorage.getItem(key);
    }
    const SecureStore = await import('expo-secure-store');
    return SecureStore.getItemAsync(key);
  },
  async set(key: string, value: string): Promise<void> {
    if (Platform.OS === 'web') {
      await AsyncStorage.setItem(key, value);
      return;
    }
    const SecureStore = await import('expo-secure-store');
    await SecureStore.setItemAsync(key, value);
  },
  async remove(key: string): Promise<void> {
    if (Platform.OS === 'web') {
      await AsyncStorage.removeItem(key);
      return;
    }
    const SecureStore = await import('expo-secure-store');
    await SecureStore.deleteItemAsync(key);
  },
};

export async function getOrCreateDeviceId(): Promise<string> {
  const stored = await storage.get(DEVICE_ID_KEY);
  if (stored) return stored;
  const id =
    Date.now().toString(36) + Math.random().toString(36).substring(2, 11);
  await storage.set(DEVICE_ID_KEY, id);
  return id;
}

export async function getStoredSession(): Promise<string | null> {
  return storage.get(COOKIE_KEY);
}

export async function clearSession(): Promise<void> {
  await storage.remove(COOKIE_KEY);
}

async function persistCookieFromResponse(headers: Headers): Promise<void> {
  const setCookie =
    headers.get('set-cookie') || headers.get('Set-Cookie') || '';
  if (!setCookie) return;
  const match = setCookie.match(/connect\.sid=([^;,\s]+)/);
  if (match) {
    await storage.set(COOKIE_KEY, `connect.sid=${match[1]}`);
  }
}

export class ApiError extends Error {
  status: number;
  data: unknown;
  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

export async function apiFetch(
  path: string,
  options: RequestInit = {},
): Promise<Response> {
  const session = await getStoredSession();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  };
  if (session) headers['Cookie'] = session;

  const response = await fetch(`${API_BASE}${path}`, { ...options, headers });
  await persistCookieFromResponse(response.headers);
  return response;
}

async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await apiFetch(path, options);
  if (!response.ok) {
    let data: Record<string, string> = {};
    try {
      data = await response.json();
    } catch {}
    throw new ApiError(
      data?.message || data?.error || `Request failed (${response.status})`,
      response.status,
      data,
    );
  }
  return response.json() as Promise<T>;
}

export const api = {
  get: <T>(path: string) => apiRequest<T>(path),
  post: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, {
      method: 'POST',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  patch: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, {
      method: 'PATCH',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  delete: <T>(path: string) => apiRequest<T>(path, { method: 'DELETE' }),
};

/** Format kobo or naira amount as ₦ string */
export function formatNaira(amount: number): string {
  return `₦${amount.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** Format date string as human-readable */
export function formatDate(dateStr: string): string {
  const d = new Date(dateStr);
  return d.toLocaleDateString('en-NG', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}
