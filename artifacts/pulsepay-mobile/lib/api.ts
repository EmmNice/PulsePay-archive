import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { SECURE_KEYS, secureStore } from '@/lib/secureStorage';
import { computeSignatureHeaders, getStoredSigningSecret } from '@/lib/requestSigning';
import { noteServerDate, serverNow } from '@/lib/serverClock';
import { extractSessionCookie, isKnownSessionCookie, mayPersistSessionCookie } from '@/lib/sessionCookie';
import { isReplayable } from '@/lib/replayPolicy';
import { filenameFromDisposition } from '@/lib/contentDisposition';
export { filenameFromDisposition };
import { isSessionRejected } from '@/lib/authFailure';
import { authCommitIsCurrent, authEpoch } from '@/lib/authEpoch';
import { notifySessionExpired } from '@/lib/sessionExpiry';
import { type PlatformConstantsLike, pickDeviceModel } from '@/lib/deviceModelSource';
import { sanitiseDeviceModel } from '@/lib/securityLogic';
import {
  defaultVerificationDeps,
  IDENTITY_CHALLENGE_HEADER,
  isVerificationRequired,
  runIdentityVerification,
  type VerificationRequired,
} from '@/lib/identityVerification';
import {
  clearTokenPair,
  getAccessToken,
  getTokenPair,
  setTokenPair,
  tokenGeneration,
} from '@/lib/tokenStore';
import {
  type TokenPair,
  isRefreshTokenExpired,
  parseTokenPair,
  shouldAttemptRefresh,
  shouldRefreshAhead,
} from '@/lib/tokenPolicy';

/*
 * Defined in `apiBase.ts`, which has no imports, so modules that need only the base URL stay
 * testable. Vitest cannot parse react-native, which this file imports.
 */
import { API_BASE } from '@/lib/apiBase';
export { API_BASE };

/*
 * Defined in `apiTimeouts.ts` for the same reason, so a test can assert they stay ordered against
 * the api-server deadline.
 */
import { BILL_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS } from '@/lib/apiTimeouts';
export { BILL_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS };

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

/**
 * Cached device id, so each request does not cost a Keystore read.
 *
 * The promise is cached rather than the string, so concurrent first calls cannot generate two ids.
 */
let deviceIdPromise: Promise<string> | null = null;

/**
 * This handset's model, computed lazily once so importing this file does not touch the bridge early.
 *
 * `undefined` = not yet computed; `null` = unavailable (iOS, web, or nothing reported).
 */
let cachedDeviceModel: string | null | undefined = undefined;

function thisDeviceModel(): string | null {
  if (cachedDeviceModel !== undefined) return cachedDeviceModel;
  try {
    // The server sanitises again before storing; this keeps malformed values off the wire.
    cachedDeviceModel = sanitiseDeviceModel(
      pickDeviceModel(Platform.OS, Platform.constants as PlatformConstantsLike),
    );
  } catch {
    // A platform that does not expose `constants` at all must not break every request.
    cachedDeviceModel = null;
  }
  return cachedDeviceModel;
}

/**
 * A device id derived from the device, so a reinstall on the same phone is recognised.
 *
 * A new device triggers the email OTP and the CBN ₦20,000/24h reactivation ceiling, so an id that
 * changed on reinstall penalised existing customers. Android uses the SSAID (survives reinstall,
 * changes on factory reset); iOS uses the IDFV. Both are hashed before use so they cannot be
 * correlated outside PulsePay. Returns null when unavailable, and the caller falls back to random.
 */
/*
 * Requires `expo-application`, compiled into the v22 binary; the runtime-version gate keeps this
 * off older binaries (see `lib/nativeBinaryContract.ts`). Hashing uses pure-JS `@noble/hashes`.
 */
async function deriveHardwareDeviceId(): Promise<string | null> {
  try {
    // Lazy and guarded, so a throwing OEM build falls back to a random id.
    const Application = require('expo-application') as typeof import('expo-application');

    let raw: string | null | undefined = null;
    if (Platform.OS === 'android') {
      // SSAID: scoped to device, user and signing key; changes only on factory reset.
      raw = Application.getAndroidId?.();
    } else if (Platform.OS === 'ios') {
      // IDFV: stable across reinstalls unless every app from the vendor is removed.
      raw = await Application.getIosIdForVendorAsync?.();
    }

    const trimmed = (raw ?? '').trim();
    // Emulators and some OEM builds return empty or all-zero ids, which would merge unrelated
    // customers into one known device.
    if (!trimmed || /^0+$/.test(trimmed.replace(/[-\s]/g, ''))) return null;

    // Hashed and namespaced so the raw hardware id is never sent or stored.
    return bytesToHex(sha256(utf8ToBytes(`pulsepay-device-v1|${Platform.OS}|${trimmed}`)));
  } catch {
    // Module missing (should not happen in v22) or a native call threw: fall back.
    return null;
  }
}

export async function getOrCreateDeviceId(): Promise<string> {
  if (deviceIdPromise) return deviceIdPromise;
  deviceIdPromise = (async () => {
    // A stored id always wins; switching existing installs would make them all look like new
    // devices and hit the OTP and ₦20,000 ceiling.
    const stored = await storage.get(DEVICE_ID_KEY);
    if (stored) return stored;

    // Without a hardware id, a per-install random value does not survive reinstall but is unique.
    const hardware = await deriveHardwareDeviceId();
    const id =
      hardware ?? Date.now().toString(36) + Math.random().toString(36).substring(2, 11);
    await storage.set(DEVICE_ID_KEY, id);
    return id;
  })().catch((err) => {
    // Never cache a failure, or a transient keystore error would drop the id from every request.
    deviceIdPromise = null;
    throw err;
  });
  return deviceIdPromise;
}

/*
 * In-memory copy of the session cookie, so each request does not cost a Keystore read.
 *
 * `undefined` = not yet loaded; `null` = loaded and absent. Only `persistCookieFromResponse` and
 * `clearSession` change the stored cookie, and both update this cache.
 */
let sessionCache: string | null | undefined = undefined;

export async function getStoredSession(): Promise<string | null> {
  if (sessionCache !== undefined) return sessionCache;
  const stored = await storage.get(COOKIE_KEY);
  // Ignore cookies with a name the server no longer accepts.
  sessionCache = isKnownSessionCookie(stored) ? stored : null;
  return sessionCache;
}

export async function clearSession(): Promise<void> {
  sessionCache = null;
  try {
    await storage.remove(COOKIE_KEY);
  } catch {
    /* A storage failure must not stop the bearer pair being cleared below. */
  }
  // The bearer pair goes with the cookie, or the refresh token could sign the customer back in.
  await clearTokenPair();
  // The profile kept for slow-network launches goes with the session it belongs to.
  await secureStore.remove(SECURE_KEYS.rememberedUser).catch(() => {});
}

/*
 * The in-flight refresh, shared by all callers.
 *
 * Refresh tokens rotate, and the server treats a reused one as a replay and revokes the whole
 * family (see refreshTokenStore.ts), so concurrent 401s must share one refresh. Reset on settle so
 * a failure is never cached.
 */
let refreshPromise: Promise<boolean> | null = null;

/**
 * Exchange the refresh token for a new pair. At most one runs at a time.
 *
 * Resolves true when the stored pair was replaced, false otherwise. Never throws, so it cannot
 * mask the caller's own failure.
 */
async function refreshBearerTokens(): Promise<boolean> {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    // The pair this refresh produces belongs to whoever was signed in NOW. See tokenStore.ts.
    const startedIn = tokenGeneration();
    const pair = await getTokenPair();
    if (!pair || isRefreshTokenExpired(pair)) return false;

    let response: Response;
    try {
      response = await apiFetch('/api/auth/refresh', {
        method: 'POST',
        body: JSON.stringify({ refreshToken: pair.refreshToken }),
        skipAuthRefresh: true,
      });
    } catch {
      // The request never arrived, so the token is still valid and is kept.
      return false;
    }

    if (!response.ok) {
      /*
       * Only 401/403 means the refresh token is spent or revoked. Other errors (503, 429,
       * gateway) say nothing about the credential, so it is kept. See lib/authFailure.ts.
       */
      // Only if nothing has replaced the pair meanwhile.
      if ((response.status === 401 || response.status === 403) && tokenGeneration() === startedIn) {
        await clearTokenPair();
      }
      return false;
    }

    const next = parseTokenPair(await readBody(response));
    if (!next) return false;
    return setTokenPair(next, startedIn);
  })().finally(() => {
    // Cleared on both paths so the next 401 can start a fresh attempt.
    refreshPromise = null;
  });

  return refreshPromise;
}

/**
 * Trade the session cookie for a bearer token pair. Cheap to call on every cold start.
 *
 * Returns false when the server cannot issue tokens (`503 BEARER_UNAVAILABLE`) or there is no
 * session; the cookie keeps working in that case.
 */
export async function enrolBearerTokens(): Promise<boolean> {
  const startedIn = tokenGeneration();
  const existing = await getTokenPair();
  if (existing && !isRefreshTokenExpired(existing)) return true;

  try {
    const response = await apiFetch('/api/auth/token', {
      method: 'POST',
      skipAuthRefresh: true,
    });
    if (!response.ok) return false;
    const pair = parseTokenPair(await readBody(response));
    if (!pair) return false;
    return await setTokenPair(pair, startedIn);
  } catch {
    return false;
  }
}

/** How long a sign-in waits for the previous account's token to be revoked. */
const PREVIOUS_ACCOUNT_REVOKE_TIMEOUT_MS = 4_000;

/**
 * Forget the bearer pair of whoever was signed in before. Call before every sign-in.
 *
 * The server prefers the bearer token over the cookie, so a leftover pair would keep the new
 * sign-in on the old account. The cookie is not cleared because it holds the reactivation marker
 * and each sign-in issues a fresh session anyway. The pair is cleared locally first, then revoked
 * with a short timeout; the server also revokes it if a sign-in arrives carrying it.
 */
export async function forgetPreviousAccountTokens(): Promise<void> {
  let previous: TokenPair | null = null;
  try {
    previous = await getTokenPair();
  } catch {
    previous = null;
  }
  await clearTokenPair();
  if (!previous?.refreshToken) return;
  try {
    await apiFetch('/api/auth/revoke', {
      method: 'POST',
      body: JSON.stringify({ refreshToken: previous.refreshToken }),
      skipAuthRefresh: true,
      timeoutMs: PREVIOUS_ACCOUNT_REVOKE_TIMEOUT_MS,
    });
  } catch {
    /* Already gone locally; the server-side revoke is a courtesy. */
  }
}

/**
 * Tell the server to revoke the family before forgetting it locally.
 *
 * Best-effort and never throws. Covers paths that discard a credential without calling
 * `POST /api/auth/logout`, which also revokes.
 */
export async function revokeBearerTokens(): Promise<void> {
  const pair = await getTokenPair();
  if (!pair?.refreshToken) return;
  try {
    await apiFetch('/api/auth/revoke', {
      method: 'POST',
      body: JSON.stringify({ refreshToken: pair.refreshToken }),
      skipAuthRefresh: true,
    });
  } catch {
    /* Local clearing is what the customer sees; it happens regardless. */
  }
}

async function persistCookieFromResponse(
  headers: Headers,
  startedEpoch: number,
  requestSession: string | null,
): Promise<void> {
  if (!authCommitIsCurrent(startedEpoch)) return;
  // A late response must not restore a cookie replaced by logout or another account.
  if (!mayPersistSessionCookie(requestSession, await getStoredSession())) return;
  const setCookie =
    headers.get('set-cookie') || headers.get('Set-Cookie') || '';
  if (!setCookie) return;
  // The customer cookie is `pulse_user_session`, not `connect.sid`. See lib/sessionCookie.ts.
  const cookie = extractSessionCookie(setCookie);
  if (cookie) {
    sessionCache = cookie; // keep the in-memory copy authoritative
    await storage.set(COOKIE_KEY, cookie);
  }
}

/**
 * Carries the machine-readable `code` alongside the message.
 *
 * Callers branch on codes whose messages are similar, for example KYC `OTP_INVALID` (retry on
 * this screen) versus `OTP_SESSION_EXPIRED` (start again).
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
 * The backend accepts 8–200 characters (`readIdempotencyKey`). Its fingerprint fallback cannot
 * tell a genuine repeat transfer from a retry.
 */
export function newIdempotencyKey(): string {
  return `m-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 12)}${Math.random().toString(36).slice(2, 8)}`;
}

interface RequestOptions extends RequestInit {
  /**
   * Set on every request that moves money. Generate once per user intent and reuse it across
   * retries of that intent.
   */
  idempotencyKey?: string;
  /** Override the request timeout. Rarely needed; the default covers the slowest legitimate call. */
  timeoutMs?: number;
  /**
   * The fetch to send with. Fin's streamed answers use `expo/fetch`, whose response body can be read
   * as it arrives; React Native's built-in fetch delivers the body only when it is complete.
   */
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
  /**
   * Do not refresh the access token for this request, before or after.
   *
   * Internal. Set on the auth endpoints and on retries so a refresh cannot trigger another.
   */
  skipAuthRefresh?: boolean;
  /** Internal: this request is already the retry after a face check (see `apiRequest`). */
  skipIdentityCheck?: boolean;
}

/**
 * How long any single request may take before it is aborted.
 *
 * Sized for the slowest legitimate call, a bill payment held open across a provider round trip.
 * See the note at the `fetch` call.
 */


export async function apiFetch(
  path: string,
  options: RequestOptions = {},
): Promise<Response> {
  const {
    idempotencyKey,
    timeoutMs: _timeoutMs,
    skipAuthRefresh,
    skipIdentityCheck: _skipIdentityCheck,
    fetchImpl,
    ...init
  } = options;
  const startedEpoch = authEpoch();

  // Refresh a token that is about to expire before sending, so the 401-and-retry path stays rare
  // on slow connections. Skipped for the auth endpoints, which would recurse.
  if (!skipAuthRefresh) {
    try {
      if (shouldRefreshAhead(await getTokenPair())) {
        await refreshBearerTokens();
      }
    } catch {
      /* A failed early refresh must not fail the request; `apiRequest` handles any 401. */
    }
  }

  const session = await getStoredSession();
  const provided = (init.headers as Record<string, string>) ?? {};
  const isFormData =
    typeof FormData !== 'undefined' && init.body instanceof FormData;

  const headers: Record<string, string> = { ...provided };

  // Let the platform set the multipart boundary; a hand-set content type omits it.
  if (!isFormData && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (session) headers['Cookie'] = session;

  /*
   * The bearer token goes alongside the cookie. The server prefers it (`bearerSessionShim`) and
   * falls back to the cookie, so unenrolled installs and expired tokens still work. An explicit
   * Authorization header from the caller is never overridden.
   */
  if (!headers['Authorization']) {
    try {
      const accessToken = await getAccessToken();
      if (accessToken) headers['Authorization'] = `Bearer ${accessToken}`;
    } catch {
      /* No bearer credential available; the cookie carries the request. */
    }
  }

  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  /*
   * The device id goes on every request. Biometric payment grants are bound to the handset and
   * re-checked when spent (`consumeBiometricAuthorization` in pinGate.ts); without the header the
   * check is skipped. Best-effort, since the id is not a credential.
   */
  /*
   * Handsets get a longer idle window than browsers (`clientKindFromHeaders` and
   * `DEVICE_BOUND_INACTIVITY_MS` in security.ts). The server records this once per session, so it
   * cannot extend a session later.
   */
  if (!headers['X-Pulse-Client']) {
    headers['X-Pulse-Client'] = `mobile-${Platform.OS}`;
  }

  if (!headers['X-Device-Id']) {
    try {
      headers['X-Device-Id'] = await getOrCreateDeviceId();
    } catch {
      /* Not fatal; see above. */
    }
  }

  /*
   * The handset model, so the customer can tell their devices apart. The server reads it only when
   * creating the session row (see api-server/src/deviceModel.ts). Absent on iOS and web.
   */
  if (!headers['X-Device-Model']) {
    const model = thisDeviceModel();
    if (model) headers['X-Device-Model'] = model;
  }

  /*
   * HMAC-sign the money-moving endpoints `computeSignatureHeaders` recognises. See
   * lib/requestSigning.ts. Only string bodies are signed; multipart uploads are never signed paths.
   * Without a secret the request goes unsigned, which the server accepts for unenrolled accounts.
   */
  try {
    const secret = await getStoredSigningSecret();
    if (secret) {
      const bodyText = typeof init.body === 'string' ? init.body : undefined;
      // The server rejects stamps more than five minutes off its clock, so use the corrected time.
      const sigHeaders = computeSignatureHeaders(
        init.method ?? 'GET',
        path,
        bodyText,
        secret,
        serverNow(),
      );
      if (sigHeaders) Object.assign(headers, sigHeaders);
    }
  } catch {
    /* Not fatal; see above. */
  }

  /*
   * Every request is bounded, so a lost response becomes an outcome the caller can handle. For a
   * debit that may be "not known yet" (see INDETERMINATE_DEBIT_MESSAGE in lib/errors.ts). The
   * default allows for a bill payment's provider round trip with fallback.
   */
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await (fetchImpl ?? fetch)(`${API_BASE}${path}`, {
      ...init,
      headers,
      // A caller's own signal wins; otherwise the timeout owns it.
      signal: init.signal ?? controller.signal,
    });
  } finally {
    // Cleared on both paths so the timer does not keep this closure alive.
    clearTimeout(timer);
  }
  // Learn the server's clock from the `Date` header for signature timestamps. Synchronous and
  // non-throwing. See lib/serverClock.ts.
  noteServerDate(response.headers.get('date'));
  await persistCookieFromResponse(response.headers, startedEpoch, session);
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

function errorFrom(status: number, body: Record<string, unknown>): ApiError {
  const message =
    (typeof body.message === 'string' && body.message) ||
    (typeof body.error === 'string' && body.error) ||
    `Request failed (${status})`;
  return new ApiError(message, status, body);
}

/** The face-check sheet's own calls: raw status codes, and never a face check of their own. */
async function identityPost(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await apiFetch(path, { method: 'POST', body: '{}', skipIdentityCheck: true });
  return { status: response.status, body: await readBody(response) };
}

async function apiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const response = await apiFetch(path, options);
  const body = await readBody(response);

  /*
   * The server asks for a face check before a risky action (lib/identityVerification.ts). Run it,
   * then send the same request once more with the passed challenge; the idempotency key is
   * unchanged, so a money request still can't happen twice. Never nested: the retry and the
   * check's own calls are marked so a second 428 is reported instead of starting another check.
   */
  if (!options.skipIdentityCheck && isVerificationRequired(response.status, body)) {
    const passed = await runIdentityVerification(
      body as VerificationRequired,
      defaultVerificationDeps(identityPost),
    );
    if (passed) {
      return apiRequest<T>(path, {
        ...options,
        skipIdentityCheck: true,
        headers: { ...((options.headers as Record<string, string>) ?? {}), [IDENTITY_CHALLENGE_HEADER]: passed },
      });
    }
    // Not finished (or failed): nothing was changed; lib/errors.ts says so in plain words.
    throw errorFrom(428, body);
  }

  if (!response.ok) {
    const code = typeof body.code === 'string' ? body.code : null;

    /*
     * One refresh, then one retry. `shouldAttemptRefresh` skips the step-up 401 ("confirm your
     * PIN"); see lib/tokenPolicy.ts. The retry reuses the original `idempotencyKey`, since a fresh
     * key could charge twice.
     */
    if (!options.skipAuthRefresh) {
      const pair = await getTokenPair().catch(() => null);
      if (shouldAttemptRefresh(response.status, code, !!pair?.refreshToken)) {
        const refreshed = await refreshBearerTokens();
        /*
         * Retry only if the request is safe to send twice. Endpoints that redeem a single-use
         * rotating credential (such as biometric grants) would fail on replay, and the failure
         * handler would then un-enrol the device.
         */
        if (refreshed && isReplayable(path)) {
          const retry = await apiFetch(path, { ...options, skipAuthRefresh: true });
          const retryBody = await readBody(retry);
          if (!retry.ok) throw errorFrom(retry.status, retryBody);
          return retryBody as T;
        }
      }
    }

    const failure = errorFrom(response.status, body);

    /*
     * Announce a dead session. `isSessionRejected` excludes the step-up 401, which must not sign
     * the customer out mid-payment. The error is still thrown.
     */
    if (response.status === 401 && isSessionRejected(failure)) {
      notifySessionExpired();
    }

    throw failure;
  }

  return body as T;
}

/**
 * `apiFetch` plus the one refresh-and-retry that `apiRequest` does, for callers that need the raw
 * response (audio, streams).
 *
 * Only for requests that are safe to send twice; nothing that moves money goes through here.
 */
export async function apiFetchWithRefresh(path: string, options: RequestOptions = {}): Promise<Response> {
  const response = await apiFetch(path, options);
  if (response.status !== 401 || options.skipAuthRefresh) return response;
  // Reading the body for its code (step-up 401s must not refresh) consumes it, so a rebuilt 401 is returned.
  const body = await readBody(response).catch(() => ({} as Record<string, unknown>));
  const code = typeof body.code === 'string' ? body.code : null;
  const pair = await getTokenPair().catch(() => null);
  const unauthorised = () => new Response(JSON.stringify(body), { status: 401, headers: { 'Content-Type': 'application/json' } });
  if (!shouldAttemptRefresh(401, code, !!pair?.refreshToken)) return unauthorised();
  if (!(await refreshBearerTokens())) return unauthorised();
  return apiFetch(path, { ...options, skipAuthRefresh: true });
}

export interface DownloadedFile {
  bytes: Uint8Array;
  contentType: string;
  /** From the server's Content-Disposition, when it sent one. */
  filename: string | null;
}

/**
 * GET a file (a PDF statement, an attachment) with the same credentials, refresh and session
 * handling as JSON requests. Failures throw ApiError with the server's message.
 */
export async function apiDownload(path: string, opts: { timeoutMs?: number } = {}): Promise<DownloadedFile> {
  const options: RequestOptions = {
    method: 'GET',
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  };
  let response = await apiFetch(path, options);

  if (!response.ok) {
    let body = await readBody(response);
    const code = typeof body.code === 'string' ? body.code : null;
    const pair = await getTokenPair().catch(() => null);
    if (shouldAttemptRefresh(response.status, code, !!pair?.refreshToken) && (await refreshBearerTokens())) {
      response = await apiFetch(path, { ...options, skipAuthRefresh: true });
      if (!response.ok) body = await readBody(response);
    }
    if (!response.ok) {
      const failure = errorFrom(response.status, body);
      if (response.status === 401 && isSessionRejected(failure)) notifySessionExpired();
      throw failure;
    }
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    bytes,
    contentType: response.headers.get('content-type') ?? 'application/octet-stream',
    filename: filenameFromDisposition(response.headers.get('content-disposition')),
  };
}

export const api = {
  /**
   * Optional `timeoutMs`, used by the cold-start session check so it fits the launch hand-off.
   * See `LAUNCH_SESSION_CHECK_TIMEOUT_MS` in apiTimeouts.ts.
   */
  get: <T>(path: string, opts?: { timeoutMs?: number }) =>
    apiRequest<T>(path, {
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    }),
  /**
   * Optional `timeoutMs` alongside `idempotencyKey`. Bill purchases need a longer budget because a
   * 9PSB sandbox vend takes 20-45s.
   */
  post: <T>(path: string, body?: unknown, opts?: { idempotencyKey?: string; timeoutMs?: number }) =>
    apiRequest<T>(path, {
      method: 'POST',
      body: body !== undefined ? JSON.stringify(body) : undefined,
      idempotencyKey: opts?.idempotencyKey,
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    }),
  patch: <T>(path: string, body?: unknown, opts?: { idempotencyKey?: string }) =>
    apiRequest<T>(path, {
      method: 'PATCH',
      body: body !== undefined ? JSON.stringify(body) : undefined,
      idempotencyKey: opts?.idempotencyKey,
    }),
  /**
   * PUT, for path-keyed upserts such as `PUT /api/fin/budgets/:category` used by Fin's actions.
   *
   * No idempotency key, since a PUT to a keyed path is already idempotent.
   */
  put: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, {
      method: 'PUT',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  /**
   * DELETE, optionally with a body.
   *
   * `/api/push/expo-token` takes the token in the body so it stays out of access logs.
   */
  delete: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, {
      method: 'DELETE',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),

  /**
   * Multipart upload, used for the KYC proof-of-address document.
   *
   * React Native's FormData streams `{ uri, name, type }` off disk instead of holding it in memory.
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

  /**
   * Multipart POST of a form the caller has already built.
   *
   * Used where the field names are a shared, tested contract, such as
   * `changeRequestLogic.requestFormData` for profile change requests.
   */
  uploadForm: <T>(path: string, form: FormData) =>
    apiRequest<T>(path, { method: 'POST', body: form }),
};

/*
 * Money formatting lives in `./formatMoney`, which has no imports so vitest can test it.
 * Re-exported for existing `@/lib/api` imports.
 */
export { formatNaira, parseAmount } from './formatMoney';

/** Format date string as human-readable */
export function formatDate(dateStr: string): string {
  const d = new Date(dateStr);
  return d.toLocaleDateString('en-NG', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}
