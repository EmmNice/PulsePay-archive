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

/*
 * Re-exported from `apiTimeouts.ts`, which holds no imports — same reason as `apiBase` above. These
 * two numbers must stay ordered against a deadline in the api-server, and a module that drags in
 * `react-native` cannot be unit-tested, so the ordering could not be asserted from here.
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
 * This handset's model, computed once.
 *
 * `Platform.constants` is a synchronous bridge read, so this is cheap — but it is also
 * constant for the life of the process, and `apiFetch` runs on every request. Computed
 * lazily rather than at module load so that importing this file does not touch the bridge
 * before React Native is ready.
 *
 * `undefined` = not yet computed; `null` = computed and unavailable (iOS, web, or a
 * platform that reported nothing). The distinction keeps a null from being recomputed on
 * every request.
 */
let cachedDeviceModel: string | null | undefined = undefined;

function thisDeviceModel(): string | null {
  if (cachedDeviceModel !== undefined) return cachedDeviceModel;
  try {
    // Sanitised here as well as on the server. The server's copy is the one that decides
    // what gets stored; this one keeps an obviously-malformed value off the wire.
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
/*
 * ── RESTORED IN THE v22 NATIVE BUILD ──────────────────────────────────────────
 *
 * `deriveHardwareDeviceId()` was removed while `expo-application` was absent from the
 * shipped binary, because a reference to a missing native module in the OTA bundle was a
 * suspected launch-crash cause (see `lib/nativeBinaryContract.ts`). The v22 APK is built
 * WITH `expo-application` compiled in — `MODULES_IN_BINARY` and `SHIPPED_VERSION_CODE`
 * were updated in the same change — so the derivation is safe to run again, and the
 * runtime-version gate guarantees this code can only ever execute on a binary that has
 * the module (a v20/v21 install has runtime 1.0.0(20)/(21) and will never receive the
 * runtime 1.0.0(22) update this ships in).
 *
 * The hash uses `@noble/hashes` (pure JS, already a dependency) rather than `expo-crypto`,
 * so no second native module is needed.
 */
async function deriveHardwareDeviceId(): Promise<string | null> {
  try {
    // Lazy require, guarded: even in a binary that has the module, a call that throws on
    // some OEM build must degrade to the random fallback rather than take a request down.
    const Application = require('expo-application') as typeof import('expo-application');

    let raw: string | null | undefined = null;
    if (Platform.OS === 'android') {
      // The SSAID. Scoped to (device, user, app signing key); survives uninstall/reinstall
      // and only changes on a factory reset — which genuinely IS a new device.
      raw = Application.getAndroidId?.();
    } else if (Platform.OS === 'ios') {
      // The IDFV. Stable across reinstalls unless every app from the same vendor is removed,
      // which is the closest iOS allows.
      raw = await Application.getIosIdForVendorAsync?.();
    }

    const trimmed = (raw ?? '').trim();
    /*
     * Reject an empty or all-zero id. Some OEM builds and every emulator return null or
     * "00000000..." — a constant that would hash identically for every such device and
     * merge unrelated customers into one "known device", a worse failure than the reinstall
     * bug. A per-install random value (the fallback below) is a poor identifier but a unique
     * one, so it is the correct last resort here.
     */
    if (!trimmed || /^0+$/.test(trimmed.replace(/[-\s]/g, ''))) return null;

    /*
     * Hashed rather than sent raw, so the value we transmit and persist is not a
     * device-tracking identifier that could be correlated with anything outside PulsePay.
     * Namespaced so the same handset yields different ids in unrelated apps.
     */
    return bytesToHex(sha256(utf8ToBytes(`pulsepay-device-v1|${Platform.OS}|${trimmed}`)));
  } catch {
    // Module missing (should not happen in v22) or a native call threw: fall back.
    return null;
  }
}

export async function getOrCreateDeviceId(): Promise<string> {
  if (deviceIdPromise) return deviceIdPromise;
  deviceIdPromise = (async () => {
    // An id this installation already has always wins. Migrating every existing customer to a
    // new id at once would make them all look like new devices on their next launch, and would
    // trigger for all of them the exact OTP-and-₦20,000-ceiling incident the hardware id was
    // meant to prevent. So existing installs keep their stored (random) id; only fresh installs
    // and reinstalls — where nothing is stored — get the hardware-derived, reinstall-stable one.
    const stored = await storage.get(DEVICE_ID_KEY);
    if (stored) return stored;

    /*
     * Prefer a hardware-anchored id so a reinstall on the SAME phone is recognised as the same
     * device — the fix for the reinstall → false "new device" → CBN ₦20,000/24h incident. When
     * the hardware id is unavailable (emulator, OEM returning null/all-zero) fall back to a
     * per-install random value: worse, because it does not survive a reinstall, but safe,
     * because it is unique per install and so never merges unrelated customers.
     */
    const hardware = await deriveHardwareDeviceId();
    const id =
      hardware ?? Date.now().toString(36) + Math.random().toString(36).substring(2, 11);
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
  try {
    await storage.remove(COOKIE_KEY);
  } catch {
    /*
     * Not a reason to keep the bearer pair. A storage failure here used to skip the line
     * below entirely, and the pair it left behind is what authenticated the next sign-in
     * as this account.
     */
  }
  /*
   * The bearer pair goes with the cookie.
   *
   * Every existing caller of `clearSession` means "forget who we were signed in as" —
   * `initAuth` on a rejected session, `logout`, the idle-expiry handler. Leaving the
   * refresh token behind at any of those points would let the next request silently
   * mint a new access token and sign the customer back in, so the two credentials are
   * discarded together rather than leaving each call site to remember both.
   */
  await clearTokenPair();
  // The profile kept for slow-network launches goes with the session it belongs to.
  await secureStore.remove(SECURE_KEYS.rememberedUser).catch(() => {});
}

/*
 * The in-flight refresh, if there is one.
 *
 * ## Why one shared promise and not one refresh per caller
 *
 * A dashboard fires several queries on mount. If the access token has expired, every
 * one of them gets a 401 at roughly the same moment, and without this they would each
 * start their own refresh. That is not merely wasteful — refresh tokens ROTATE, and
 * presenting an already-rotated one is treated by the server as a replay, which
 * revokes the entire token family (see the api-server's refreshTokenStore.ts). So
 * five concurrent refreshes would have one succeed and the rest arrive holding a token
 * that had just been retired, and the app would sign itself out at exactly the moment
 * it was trying to stay signed in.
 *
 * The first caller creates the promise; the rest await the same one and then retry
 * with whatever it produced. This is the same single-flight shape as `deviceIdPromise`
 * above, including the reset on settle — a failure must never be cached, or one
 * offline moment would leave the app permanently unable to refresh.
 */
let refreshPromise: Promise<boolean> | null = null;

/**
 * Exchange the refresh token for a new pair. At most one runs at a time.
 *
 * Resolves true when the stored pair has been replaced with a working one. Resolves
 * false — never throws — when it could not be, because every caller is on a path that
 * already has a failure to report and a second one thrown from here would mask it.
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
      // The request never arrived. The token is untouched and still worth trying
      // later, so it is deliberately NOT discarded here.
      return false;
    }

    if (!response.ok) {
      /*
       * 401/403 is the server saying this refresh token is finished — spent, revoked,
       * or from a family it has killed. That is the one case where discarding it is
       * right, and the customer will be asked to sign in.
       *
       * Anything else (503 while the database is slow, 429, a gateway error) says
       * nothing about the credential, so it is kept. Throwing away a working refresh
       * token because of a deploy is the exact bug `lib/authFailure.ts` was written to
       * stop, and this is the same mistake in a new place.
       */
      // Only if nothing has replaced the pair meanwhile — a newer one is not this one.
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
 * Trade the session cookie for a bearer token pair.
 *
 * Safe and cheap to call on every cold start: it returns immediately when a live pair
 * is already held. This is what migrates an existing install — the app is holding a
 * valid cookie, so the exchange needs no password and the customer sees nothing.
 *
 * Returns false when the deployment cannot issue tokens (`503 BEARER_UNAVAILABLE`, e.g.
 * the migration has not run) or when there is no session to exchange. False is not an
 * error state: the cookie keeps working exactly as it does today, which is what makes
 * this rollout reversible.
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
 * Forget the bearer pair of whoever was signed in before. Call before EVERY sign-in.
 *
 * ## The bug this exists for
 *
 * A customer created a new account, signed in, and found themselves inside their OLD
 * account. The sign-in itself worked and set the new account's cookie. But this client
 * sends the bearer token alongside the cookie, the server prefers the bearer token, and
 * the stored pair still belonged to the old account — `enrolBearerTokens` returned early
 * because "a live pair is already held". From then on every request, and every refresh,
 * authenticated as the old account.
 *
 * ## Why the cookie is NOT cleared here
 *
 * The device-reactivation step keeps a pre-authentication marker in the cookie's session
 * between the password and the emailed code, and every sign-in issues a fresh session id
 * anyway, so the cookie cannot carry the old account forward. The bearer pair is the only
 * credential that outlives a sign-in, so it is the one that goes.
 *
 * ## Order
 *
 * Cleared locally FIRST, so no request from here on can carry it — including a pre-emptive
 * refresh, which would otherwise rotate it and rebuild the old account's session. Then
 * revoked server-side with a short bound: a sign-in must not wait on a slow network for
 * the sake of a credential that is already gone from the handset. The server also revokes
 * it if the sign-in arrives carrying it, so a missed revoke is covered.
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
 * Best-effort and never throws: a sign-out must complete on the handset whether or not
 * the network is there. The server also revokes on `POST /api/auth/logout`, so this is
 * belt and braces for the paths that discard a credential without logging out.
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
  // A rolling response may arrive after logout or another account has replaced
  // this request's session. It must never resurrect the request's old cookie.
  if (!mayPersistSessionCookie(requestSession, await getStoredSession())) return;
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
  /**
   * The fetch to send with. Fin's streamed answers use `expo/fetch`, whose response body can be read
   * as it arrives; React Native's built-in fetch delivers the body only when it is complete.
   */
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
  /**
   * Do not refresh the access token for this request, before or after.
   *
   * Internal. Set on the auth endpoints themselves and on a retry, which is what stops
   * a refresh from triggering a refresh: `/api/auth/refresh` answering 401 would
   * otherwise call itself until the stack ran out.
   */
  skipAuthRefresh?: boolean;
  /** Internal: this request is already the retry after a face check (see `apiRequest`). */
  skipIdentityCheck?: boolean;
}

/**
 * How long any single request may take before it is aborted.
 *
 * See the note at the `fetch` call for why this exists at all. Sized for the slowest
 * legitimate call in the app — a bill payment, which is held open across a provider round
 * trip — because a ceiling that cuts off work about to succeed creates ambiguity rather
 * than removing it.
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

  /*
   * Replace the access token BEFORE sending, if it is about to expire.
   *
   * This is what keeps the 401-and-retry path below rare rather than routine. Without
   * it, every fifteen minutes one unlucky request pays for two round trips — and on a
   * slow Nigerian mobile connection that is a visible stall, on whichever screen
   * happened to ask first. Refreshing a minute early costs one background request that
   * was going to be needed anyway.
   *
   * Skipped for the auth endpoints themselves, or this would recurse.
   */
  if (!skipAuthRefresh) {
    try {
      if (shouldRefreshAhead(await getTokenPair())) {
        await refreshBearerTokens();
      }
    } catch {
      /*
       * A failed pre-emptive refresh must not fail the request. The token may still be
       * valid for up to another minute, and if it is not, the reactive path in
       * `apiRequest` will deal with the 401 properly.
       */
    }
  }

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

  /*
   * The bearer token, alongside the cookie rather than instead of it.
   *
   * Both are sent deliberately. The server prefers the bearer token when it verifies
   * (`bearerSessionShim` in the api-server) and falls back to the cookie when it does
   * not, so an install that has not yet enrolled, a deployment that cannot issue
   * tokens, and a token that has just aged out all keep working with no special case
   * here. It also means this change can be rolled back server-side without stranding
   * an app that has already stored a pair.
   *
   * Not set for an unauthenticated request, and never overriding a header a caller
   * passed explicitly.
   */
  if (!headers['Authorization']) {
    try {
      const accessToken = await getAccessToken();
      if (accessToken) headers['Authorization'] = `Bearer ${accessToken}`;
    } catch {
      /* No bearer credential available — the cookie carries the request. */
    }
  }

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
   * What this handset calls itself, so the customer can tell their devices apart.
   *
   * The server reads it ONCE, when it creates the session row, and ignores it on every
   * request afterwards — so this header cannot relabel a live session (see
   * api-server/src/deviceModel.ts). Sending it on every request rather than only at login
   * is the same trade the device id makes above: the alternative is remembering to add it
   * at each of the three login paths, and the one that gets forgotten loses the label
   * silently instead of failing.
   *
   * Null on iOS and web, where the platform does not report a model. Never fatal: a
   * missing model means the session keeps the server-derived platform label it has today.
   */
  if (!headers['X-Device-Model']) {
    const model = thisDeviceModel();
    if (model) headers['X-Device-Model'] = model;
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
      /*
       * `serverNow()`, not `Date.now()`. The server rejects a stamp more than five minutes from its
       * own clock, so signing with an uncorrected device clock is what made a wrong-clock handset
       * unable to move money at all.
       */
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
    response = await (fetchImpl ?? fetch)(`${API_BASE}${path}`, {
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
  /*
   * Learn the server's clock from this response, for the signature timestamp.
   *
   * Every response carries a `Date` header, so the correction costs no extra request. A signed
   * money-moving request is refused when its timestamp is more than five minutes from the server's
   * clock, and that stamp used to come off the DEVICE clock — so a handset with a wrong clock could
   * not transfer or withdraw at all, and the message it got ("sign out and sign in again") repairs
   * the other causes of that refusal and not this one. See lib/serverClock.ts.
   *
   * Synchronous and non-throwing; any persistence it does is fire-and-forget.
   */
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
     * One refresh, then one retry, then give up.
     *
     * `shouldAttemptRefresh` is what keeps this from firing on the step-up 401 — the
     * one 401 that means "confirm your PIN", not "your token is dead". Refreshing
     * there would loop forever while the customer waited for a prompt that never
     * came; see lib/tokenPolicy.ts.
     *
     * The retry carries the ORIGINAL options, and that includes `idempotencyKey`. It
     * has to: this path exists to re-send money-moving requests, and re-sending one
     * with a fresh key is how a customer gets charged twice. `skipAuthRefresh` is set
     * so a second 401 is reported rather than starting the cycle again.
     */
    if (!options.skipAuthRefresh) {
      const pair = await getTokenPair().catch(() => null);
      if (shouldAttemptRefresh(response.status, code, !!pair?.refreshToken)) {
        const refreshed = await refreshBearerTokens();
        /*
         * Refresh, then retry — but ONLY if this request is safe to send twice.
         *
         * `isReplayable` is the important half. Some endpoints redeem a single-use,
         * ROTATING credential, and replaying one of those is guaranteed to fail: the
         * first attempt spends the token and issues its replacement, so the retry
         * arrives holding a value the server has already retired. The client then reads
         * that second refusal as "this credential is dead" and deletes the enrolment.
         *
         * That is not hypothetical — it is the defect this guard was added for. Biometric
         * payment authorisation broke on every bill and every transfer: the retry spent
         * a token that no longer existed, and the failure handler un-enrolled the device,
         * so the Face ID button then stopped appearing at all.
         *
         * A money request is safe to replay because it carries an idempotency key. A
         * rotating credential cannot be made idempotent by construction, so the only
         * correct answer is not to replay it.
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
     * ── ANNOUNCE A DEAD SESSION, ONCE ────────────────────────────────────────────
     *
     * Reached only after the refresh-and-retry above has failed or been skipped, so by
     * here a 401 that is not a step-up really does mean the session is gone.
     *
     * `isSessionRejected` rather than a bare `status === 401`: the step-up 401 means
     * "confirm your PIN", and treating that as an expiry would sign a customer out in
     * the middle of paying for something.
     *
     * This does NOT swallow the error. The request still throws, so the screen that made
     * it still shows whatever it shows; the announcement is a separate side effect that
     * ends with a sign-in prompt instead of a screen the customer can no longer use.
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
 * response (audio, streams). Fin's voice used `apiFetch` alone, so a clip requested just as the
 * access token expired failed with 401 and was never retried.
 *
 * Only for requests that are safe to send twice; nothing that moves money goes through here.
 */
export async function apiFetchWithRefresh(path: string, options: RequestOptions = {}): Promise<Response> {
  const response = await apiFetch(path, options);
  if (response.status !== 401 || options.skipAuthRefresh) return response;
  // The 401 body is read to learn its code (a step-up 401 must not trigger a refresh). That consumes
  // the response, so when no refresh happens the caller gets the code-bearing status alone.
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
 * handling as every JSON request — the JSON helpers parse the body, so they cannot carry bytes.
 *
 * One refresh-and-retry on a dead access token, exactly as `apiRequest`; a failure is thrown as
 * the same ApiError, carrying the server's own message.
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
   * `timeoutMs` is accepted here for the same reason it is on `post` below: `apiRequest` has
   * always supported it and this wrapper simply did not pass it through.
   *
   * The caller that needs it is the COLD-START session check. `GET /api/auth/me` on the default
   * 45s budget could outlive the launch reveal's 4s hand-off ceiling by ~41s, and what showed
   * through in between was a blank canvas. See `LAUNCH_SESSION_CHECK_TIMEOUT_MS` in apiTimeouts.ts.
   *
   * Optional, so every existing `api.get(path)` call site is unchanged and keeps the default.
   */
  get: <T>(path: string, opts?: { timeoutMs?: number }) =>
    apiRequest<T>(path, {
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    }),
  /**
   * `timeoutMs` is accepted here as well as `idempotencyKey`.
   *
   * `apiRequest` has always supported it; this wrapper simply did not pass it through, so the only
   * way to give one call a different budget was to bypass `api.post` entirely. The bill purchases
   * need it: a 9PSB vend runs 20-45s against the sandbox while every other call answers in under a
   * second, and the alternative to a per-call budget is raising the global default and making a hung
   * READ hold the customer for a minute and a half.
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

  /**
   * Multipart POST of a form the caller has already built.
   *
   * `upload` above covers the common case — one file plus some string fields — by assembling
   * the form itself. This exists for the case where the field names ARE the contract and are
   * asserted against the server elsewhere: the profile change request builds its body in
   * `changeRequestLogic.requestFormData`, which both clients share and a parity test pins.
   * Routing that through `upload` would mean the field names lived in two places, and the
   * one this helper is called from is the one under test.
   *
   * Everything `upload` relies on still applies: `apiFetch` leaves Content-Type unset for a
   * FormData body so the platform adds the boundary, and HMAC signing skips non-string
   * bodies.
   */
  uploadForm: <T>(path: string, form: FormData) =>
    apiRequest<T>(path, { method: 'POST', body: form }),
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
