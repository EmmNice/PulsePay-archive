import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { secureStore } from '@/lib/secureStorage';
import { computeSignatureHeaders, getStoredSigningSecret } from '@/lib/requestSigning';
import { extractSessionCookie, isKnownSessionCookie } from '@/lib/sessionCookie';

/*
 * Re-exported from `apiBase.ts`, which holds no other imports.
 *
 * Every existing `import { API_BASE } from '@/lib/api'` keeps working, and there is still
 * exactly one definition. It moved because this file imports `react-native`, and this
 * project's Vitest setup cannot parse react-native's Flow-syntax entry point — so anything
 * that needed only the base URL became untestable by importing it from here. The crash
 * reporter is the module that made that unacceptable.
 */
import { API_BASE } from '@/lib/apiBase';
export { API_BASE };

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
 * Cached device id.
 *
 * `apiFetch` sends the device id on EVERY request, and without this that is a
 * secure-store read per request — on Android a JNI hop into the Keystore, on a
 * screen that fires five calls on mount. The value never changes for the life of
 * the install, so reading it once is correct rather than merely faster. The
 * promise itself is cached, not the resolved string, so concurrent first calls
 * cannot both generate an id and race to write different ones.
 */
let deviceIdPromise: Promise<string> | null = null;

/**
 * A device id derived from the DEVICE, not from this installation.
 *
 * ## The bug this fixes
 *
 * This function used to be:
 *
 *     const id = Date.now().toString(36) + Math.random().toString(36).substring(2, 11);
 *
 * A random string, stored in SecureStore. SecureStore is app-scoped, so uninstalling the app
 * destroys it — and reinstalling minted a brand-new id. The server compares this value to
 * decide whether it has seen the device before (`computeDeviceHash` is essentially
 * `sha256(deviceId + userAgent)`), so a customer reinstalling on the SAME phone was, by
 * construction, unrecognisable.
 *
 * The consequence was not cosmetic. A new device trips `bindingStepUp` in the login handler,
 * which sets `cbnCeilingApplies`, which writes `reactivation_limit_until = now + 24h` — so
 * every reinstall forced an email OTP and then **capped the customer at ₦20,000 for 24 hours**,
 * citing a CBN anti-fraud rule that was never meant to fire for a phone the customer had been
 * using all along.
 *
 * ## What it uses instead
 *
 * - **Android: `getAndroidId()`** — the SSAID. Scoped to (device, user, app signing key) and
 *   survives uninstall/reinstall; it only changes on a factory reset, which genuinely IS a new
 *   device.
 * - **iOS: `getIosIdForVendorAsync()`** — the IDFV. Stable across reinstalls unless every app
 *   from the same vendor is removed, which is the closest iOS allows.
 *
 * Both are hashed rather than sent raw, so the value we transmit and store is not a
 * device-tracking identifier that could be correlated with anything outside PulsePay.
 *
 * ## Why an already-stored id still wins
 *
 * Existing installations keep the id they already have. If this switched everyone to a
 * hardware-derived value at once, every current customer would look like a new device on their
 * next launch and would ALL get the OTP and the ₦20,000 ceiling — causing at a stroke exactly
 * the incident this is meant to prevent. So the hardware id is only used when there is nothing
 * stored: fresh installs get it immediately, and existing installs migrate naturally the next
 * time they reinstall.
 *
 * ## Why the random fallback is kept
 *
 * `getAndroidId` can return null or empty on some OEM builds and on emulators, and a
 * `deviceId` of `""` would hash to the same value for every such device — merging unrelated
 * customers into one "known device". A per-install random value is a worse identifier but a
 * safe one, so it remains the last resort.
 */
async function deriveHardwareDeviceId(): Promise<string | null> {
  try {
    /*
     * Loaded lazily, and a missing module is a normal outcome.
     *
     * `expo-application` and `expo-crypto` are NATIVE modules. They are compiled into the
     * binary, not shipped in the JS bundle — so an over-the-air update carrying this code can
     * land on an older build that does not contain them. A top-level `import` would throw
     * during module evaluation and take the whole app down on launch, which is a far worse
     * outcome than the bug being fixed here.
     *
     * `require` inside the try means an older build simply gets `null` from this function and
     * falls back to the stored random id — the previous behaviour, no crash — while a build
     * that has the modules gets the stable hardware id. The app self-upgrades the moment the
     * native side catches up, with no second code path to maintain.
     */
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Application = require('expo-application');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Crypto = require('expo-crypto');
    if (!Application || !Crypto?.digestStringAsync) return null;

    const sha256Hex = async (input: string): Promise<string> => {
      const digest = await Crypto.digestStringAsync(
        Crypto.CryptoDigestAlgorithm.SHA256,
        input,
      );
      return String(digest).slice(0, 32);
    };

    if (Platform.OS === 'android') {
      const ssaid = Application.getAndroidId?.();
      if (ssaid && ssaid.trim() && !/^0+$/.test(ssaid.trim())) {
        return `a:${await sha256Hex(ssaid.trim())}`;
      }
      return null;
    }
    if (Platform.OS === 'ios') {
      const idfv = await Application.getIosIdForVendorAsync?.();
      if (idfv && idfv.trim()) return `i:${await sha256Hex(idfv.trim())}`;
      return null;
    }
    // Web has no stable hardware handle; the stored random value is correct there.
    return null;
  } catch {
    return null;
  }
}

export async function getOrCreateDeviceId(): Promise<string> {
  if (deviceIdPromise) return deviceIdPromise;
  deviceIdPromise = (async () => {
    // An id this installation already has wins — see the docblock for why migrating
    // everyone at once would cause the very incident this fixes.
    const stored = await storage.get(DEVICE_ID_KEY);
    if (stored) return stored;

    const hardware = await deriveHardwareDeviceId();
    const id =
      hardware ??
      // Last resort only: an OEM that reports no SSAID, an emulator, or web.
      Date.now().toString(36) + Math.random().toString(36).substring(2, 11);
    await storage.set(DEVICE_ID_KEY, id);
    return id;
  })().catch((err) => {
    // Never cache a failure: a transient keystore error must not permanently
    // strip the device id off every subsequent request.
    deviceIdPromise = null;
    throw err;
  });
  return deviceIdPromise;
}

/*
 * In-memory copy of the session cookie.
 *
 * `apiFetch` reads the session on EVERY request. On native `storage.get` is a
 * Keystore read — a JNI hop — so a screen that fires five queries on mount paid
 * five serial Keystore reads before any of them left the device. The device id
 * (below) was cached for exactly this reason; the session, read far more often,
 * was not. This closes that gap.
 *
 * `undefined` = not yet loaded from storage; `null` = loaded and absent. The
 * cache is kept authoritative by the only two things that change the stored
 * cookie: `persistCookieFromResponse` (a Set-Cookie on any response) and
 * `clearSession` (sign-out). Both update it below, so a read never returns a
 * value the storage layer would contradict.
 */
let sessionCache: string | null | undefined = undefined;

export async function getStoredSession(): Promise<string | null> {
  if (sessionCache !== undefined) return sessionCache;
  const stored = await storage.get(COOKIE_KEY);
  // A value written by a build that used a name the server no longer accepts would
  // look like a live session and authenticate nobody.
  sessionCache = isKnownSessionCookie(stored) ? stored : null;
  return sessionCache;
}

export async function clearSession(): Promise<void> {
  sessionCache = null;
  await storage.remove(COOKIE_KEY);
}

async function persistCookieFromResponse(headers: Headers): Promise<void> {
  const setCookie =
    headers.get('set-cookie') || headers.get('Set-Cookie') || '';
  if (!setCookie) return;
  /*
   * The name is not `connect.sid`.
   *
   * This looked for the express-session default; the server renamed the customer
   * session to `pulse_user_session` so that admin capability could move onto a
   * separate, path-scoped cookie. The regex therefore stopped matching, nothing was
   * ever written, and `apiFetch` below never sent a `Cookie` header — so the app
   * depended entirely on the platform cookie jar, which does not reliably survive
   * process death or an app update. That is the "it signs me out for no reason" bug.
   *
   * See lib/sessionCookie.ts, where the extraction is pure and tested.
   */
  const cookie = extractSessionCookie(setCookie);
  if (cookie) {
    sessionCache = cookie; // keep the in-memory copy authoritative
    await storage.set(COOKIE_KEY, cookie);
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
  /**
   * Override the request timeout. Rarely needed — the default is sized for the slowest
   * legitimate call. Raising it for a debit does not make the outcome more certain; it only
   * moves the moment at which the app has to admit it does not know yet.
   */
  timeoutMs?: number;
}

/**
 * How long any single request may take before it is aborted.
 *
 * See the note at the `fetch` call for why this exists at all. Sized for the slowest
 * legitimate call in the app — a bill payment, which is held open across a provider round
 * trip — because a ceiling that cuts off work about to succeed creates ambiguity rather
 * than removing it.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;

export async function apiFetch(
  path: string,
  options: RequestOptions = {},
): Promise<Response> {
  const { idempotencyKey, timeoutMs: _timeoutMs, ...init } = options;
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

  /*
   * The device id, on every request.
   *
   * Added for biometric payment authorisation: a grant minted after Face ID is
   * bound to the handset that authorised it, and the server re-checks that binding
   * when the grant is spent (`consumeBiometricAuthorization` in the api-server's
   * pinGate.ts). Without the header there the check has nothing to compare and is
   * skipped, so sending it is what makes the binding real rather than documented.
   *
   * Sent globally rather than only on money-out calls, because the alternative is
   * remembering to add it at each new payment endpoint — and the one that gets
   * forgotten silently loses the binding instead of failing.
   *
   * Best-effort: if the id cannot be read, the request still goes. A device id is
   * not a credential — it identifies hardware and is not secret — so a missing one
   * must never be the reason a customer cannot see their balance.
   */
  /*
   * Say which client this is.
   *
   * The server gives a session on a handset a longer idle window than one in a
   * browser, because on a handset the lock is enforced by the OS and the session
   * cookie lives in the Keychain/Keystore — see `clientKindFromHeaders` and
   * `DEVICE_BOUND_INACTIVITY_MS` in the api-server's security.ts. Without this header
   * the app is indistinguishable from a browser and gets the 24-hour window, which is
   * what made customers sign in again every day.
   *
   * The server records it once, on the session's first authenticated request, and
   * ignores it afterwards, so it cannot be used to extend a session later.
   */
  if (!headers['X-Pulse-Client']) {
    headers['X-Pulse-Client'] = `mobile-${Platform.OS}`;
  }

  if (!headers['X-Device-Id']) {
    try {
      headers['X-Device-Id'] = await getOrCreateDeviceId();
    } catch {
      /* not fatal — see above */
    }
  }

  /*
   * HMAC-sign the request, for the small set of money-moving endpoints
   * `computeSignatureHeaders` recognises (transfers, card fund/withdraw, vault
   * deposit/withdraw). See lib/requestSigning.ts.
   *
   * Only a plain-string JSON body is signed — `init.body` is a FormData for the
   * one multipart upload this client makes (`api.upload`, for KYC documents),
   * which is never one of the signed paths, so `typeof body === 'string'`
   * correctly excludes it without needing to check the path twice.
   *
   * Best-effort: a missing secret (unenrolled install) or a hashing failure
   * both mean the request goes out unsigned, which is the server's accepted
   * fail-open state for an account with no secret — never a reason to block a
   * customer's own transfer.
   */
  try {
    const secret = await getStoredSigningSecret();
    if (secret) {
      const bodyText = typeof init.body === 'string' ? init.body : undefined;
      const sigHeaders = computeSignatureHeaders(init.method ?? 'GET', path, bodyText, secret);
      if (sigHeaders) Object.assign(headers, sigHeaders);
    }
  } catch {
    /* not fatal — see above */
  }

  /*
   * Every request is bounded. This was a bare `await fetch(...)` with no timeout.
   *
   * A customer bought ₦200 of airtime, entered their PIN, and the screen never changed.
   * The purchase had SUCCEEDED — wallet debited, delivered at 9PSB, `completed` in the
   * ledger, HTTP 201 sent — but the response never arrived on the handset, so this promise
   * stayed pending forever. `loading` stayed true, neither the success nor the error branch
   * ever ran, and the app showed a keypad that looked idle. The customer had no way to know
   * whether their money had gone.
   *
   * An unbounded request cannot fail, and something that cannot fail cannot be handled. A
   * timeout converts an invisible hang into an outcome the caller can reason about — which
   * is the whole point, because for a debit "we do not know yet" is a legitimate answer that
   * must be shown honestly (see INDETERMINATE_DEBIT_MESSAGE in lib/errors.ts) rather than
   * guessed at in either direction.
   *
   * 45 seconds because a bill payment is held open for a real provider round trip: the
   * airtime route debits, then awaits 9PSB VAS with a Flutterwave fallback, then records
   * revenue, and only then responds. A shorter ceiling would abort purchases that were about
   * to succeed and manufacture the very ambiguity this exists to bound.
   */
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers,
      // A caller's own signal wins; otherwise the timeout owns it.
      signal: init.signal ?? controller.signal,
    });
  } finally {
    // Cleared on both paths: a pending timer holds this closure alive for its full duration
    // on every successful request.
    clearTimeout(timer);
  }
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
   * PUT, for the endpoints that upsert.
   *
   * Added because Fin's confirmable actions post back the method the SERVER chose, and two of
   * the three are PUTs — `PUT /api/fin/budgets/:category` and `PUT /api/fin/memory/:kind`, both
   * upserts keyed on the path. Without this the mobile client would have had to substitute
   * POST, which those routes do not answer.
   *
   * No idempotency key parameter, deliberately: a PUT to a keyed path is already idempotent by
   * construction, so a retry cannot duplicate anything and a key would imply otherwise.
   */
  put: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, {
      method: 'PUT',
      body: body !== undefined ? JSON.stringify(body) : undefined,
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

/*
 * Money formatting lives in `./formatMoney`, which imports nothing.
 *
 * Re-exported here so that every existing `import { formatNaira } from '@/lib/api'`
 * keeps working — there are dozens, and rewriting them all would be a large diff
 * across every screen for no behavioural gain.
 *
 * It was MOVED because this module imports `react-native`, whose `index.js` uses
 * Flow's `import typeof` syntax and cannot be parsed by vitest. Nothing in this file
 * is reachable from a test, which is exactly how a formatter that silently ignored
 * its own options shipped and stayed shipped. See the note in `formatMoney.ts`.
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
