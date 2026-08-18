import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { secureStore } from '@/lib/secureStorage';

export const API_BASE =
  process.env.EXPO_PUBLIC_API_URL || 'https://pulsepay.com.ng';

const COOKIE_KEY = 'pulsepay_session';
const DEVICE_ID_KEY = 'pulsepay_device_id';

/**
 * The session cookie and device id are credentials, so they go through
 * `secureStore`, which refuses to fall back to AsyncStorage on native. On web
 * there is no keychain, so AsyncStorage is the only option available.
 */
const storage = {
  async get(key: string): Promise<string | null> {
    if (Platform.OS === 'web') return AsyncStorage.getItem(key);
    return secureStore.get(key);
  },
  async set(key: string, value: string): Promise<void> {
    if (Platform.OS === 'web') {
      await AsyncStorage.setItem(key, value);
      return;
    }
    await secureStore.set(key, value);
  },
  async remove(key: string): Promise<void> {
    if (Platform.OS === 'web') {
      await AsyncStorage.removeItem(key);
      return;
    }
    await secureStore.remove(key);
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

/**
 * Carries the machine-readable `code` alongside the message.
 *
 * The previous version stored the parsed body in an untyped `data` field and
 * exposed only `message`, so every caller that needed to branch on a code had to
 * cast `data` back to a shape. That is not a cosmetic problem: the backend uses
 * codes to distinguish outcomes whose messages are deliberately similar, and the
 * most important of those is on the KYC OTP path. `OTP_INVALID` means "wrong
 * digits, stay on this screen and let them retry", while `OTP_SESSION_EXPIRED`
 * means "this session is dead, send them back to the start". Both originate from
 * the same provider response code. A client that only reads the message cannot
 * reliably tell them apart, and picking wrong in either direction is bad: either
 * a customer loses a valid session on one typo, or they retype a code forever
 * into a session that can never accept it.
 */
export class ApiError extends Error {
  status: number;
  code?: string;
  data: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    data: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = typeof data.code === 'string' ? data.code : undefined;
    this.data = data;
  }
}

/**
 * A per-operation key so a retried money request is not applied twice.
 *
 * The backend accepts 8–200 characters (`readIdempotencyKey` in the api-server)
 * and falls back to fingerprinting the request when the header is absent. The
 * fallback is a safety net for old clients, not something to rely on: it cannot
 * tell a genuine second transfer of the same amount to the same person from a
 * retry of the first one. Sending a real key removes that ambiguity, so we do.
 */
export function newIdempotencyKey(): string {
  return `m-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 12)}${Math.random().toString(36).slice(2, 8)}`;
}

interface RequestOptions extends RequestInit {
  /**
   * Set on every request that moves money. Generate once per user intent and
   * reuse it across retries of that same intent — regenerating per attempt
   * defeats the point.
   */
  idempotencyKey?: string;
}

export async function apiFetch(
  path: string,
  options: RequestOptions = {},
): Promise<Response> {
  const { idempotencyKey, ...init } = options;
  const session = await getStoredSession();
  const provided = (init.headers as Record<string, string>) ?? {};
  const isFormData =
    typeof FormData !== 'undefined' && init.body instanceof FormData;

  const headers: Record<string, string> = { ...provided };

  // Let the platform set the multipart boundary. Declaring the content type by
  // hand omits it, and the server then rejects the body as malformed.
  if (!isFormData && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (session) headers['Cookie'] = session;
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  const response = await fetch(`${API_BASE}${path}`, { ...init, headers });
  await persistCookieFromResponse(response.headers);
  return response;
}

async function readBody(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    // A proxy or gateway error page rather than our API. Keep it out of the UI.
    return {};
  }
}

async function apiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const response = await apiFetch(path, options);
  const body = await readBody(response);

  if (!response.ok) {
    const message =
      (typeof body.message === 'string' && body.message) ||
      (typeof body.error === 'string' && body.error) ||
      `Request failed (${response.status})`;
    throw new ApiError(message, response.status, body);
  }

  return body as T;
}

export const api = {
  get: <T>(path: string) => apiRequest<T>(path),
  post: <T>(path: string, body?: unknown, opts?: { idempotencyKey?: string }) =>
    apiRequest<T>(path, {
      method: 'POST',
      body: body !== undefined ? JSON.stringify(body) : undefined,
      idempotencyKey: opts?.idempotencyKey,
    }),
  patch: <T>(path: string, body?: unknown, opts?: { idempotencyKey?: string }) =>
    apiRequest<T>(path, {
      method: 'PATCH',
      body: body !== undefined ? JSON.stringify(body) : undefined,
      idempotencyKey: opts?.idempotencyKey,
    }),
  /**
   * DELETE, optionally with a body.
   *
   * A body on DELETE is unusual but the server expects one for
   * `/api/push/expo-token`, where the thing being deleted is identified by a token
   * rather than by a path segment — and a push token in a URL would end up in access
   * logs and proxy history.
   */
  delete: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, {
      method: 'DELETE',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),

  /**
   * Multipart upload, used for the KYC proof-of-address document.
   *
   * React Native's FormData takes `{ uri, name, type }` in place of a Blob and
   * streams the file off disk, so a 5 MB document never has to be held in JS
   * memory as base64.
   */
  upload: <T>(
    path: string,
    field: string,
    file: { uri: string; name: string; type: string },
    extra?: Record<string, string>,
  ) => {
    const form = new FormData();
    // The RN FormData signature genuinely differs from the DOM one here.
    form.append(field, file as unknown as Blob);
    for (const [key, value] of Object.entries(extra ?? {})) {
      form.append(key, value);
    }
    return apiRequest<T>(path, { method: 'POST', body: form });
  },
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
