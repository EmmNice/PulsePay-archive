import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { router } from 'expo-router';
import { onSessionExpired, resetSessionExpiryLatch } from '@/lib/sessionExpiry';
import {
  consumeFinAwaySince,
  markFinAwaySince,
  markFinNeedsFreshThread,
  resetFinThreadIfFlagged,
  shouldStartFreshThreadAfterAbsence,
} from '@/lib/finThreadReset';
import {
  api,
  ApiError,
  apiFetch,
  clearSession,
  enrolBearerTokens,
  getOrCreateDeviceId,
} from '@/lib/api';
/*
 * Imported from `apiTimeouts` rather than `lib/api`'s re-export so the ordering against
 * `LAUNCH_AUTH_WAIT_CEILING_MS` can be asserted in a test — `lib/api.ts` pulls in `react-native`,
 * which this project's Vitest setup cannot parse. That is the whole reason apiTimeouts.ts exists.
 */
import { LAUNCH_SESSION_CHECK_TIMEOUT_MS } from '@/lib/apiTimeouts';
import {
  attemptBiometricUnlock,
  checkBiometricAvailability,
  type BiometricAvailability,
  type BiometricUnlockOutcome,
} from '@/lib/appLock';
import { getCachedPushToken } from '@/lib/notifications';
import {
  clearBiometricToken,
  persistRotatedToken,
  readBiometricToken,
  storeBiometricToken,
} from '@/lib/biometricLogin';
import { PREFERENCE_KEYS, preferenceStore } from '@/lib/secureStorage';
import {
  isStepUpRequired,
  shouldClearStoredSession,
  shouldForgetBiometricCredentialForStatus,
  transientFailureMessage,
} from '@/lib/authFailure';
import { storeSigningSecret } from '@/lib/requestSigning';
import {
  clearQueryCacheForAuthChange,
  hydrateQueryCache,
  queryClient,
  saveQueryCache,
} from '@/lib/queryClient';
import { prefetchDashboard } from '@/lib/dashboardPrefetch';
import type { User } from '@/lib/types';

/** Outcome of verifying the transaction PIN, carrying the backend's security signal. */
export interface PinVerifyResult {
  valid: boolean;
  /** Backend code, e.g. WRONG_PIN | ACCOUNT_LOCKED | PIN_SETUP_REQUIRED. */
  code?: string;
  message?: string;
  /** Tries left before the 24-hour money-out restriction. */
  attemptsLeft?: number;
  locked?: boolean;
  /** ISO timestamp the restriction lifts, when locked. */
  restrictedUntil?: string;
}

/** Outcome of the password fallback on the lock screen. */
export interface PasswordUnlockResult {
  unlocked: boolean;
  message?: string;
  attemptsRemaining?: number;
  /** The 24-hour sign-in lock is in force. */
  blocked?: boolean;
  /** The session died while locked — the customer must sign in again. */
  sessionExpired?: boolean;
}

export type LoginResult =
  | { type: 'success' }
  | { type: 'otp_required' }
  /**
   * Backend returns 202 + { code: "REQUIRES_REACTIVATION", userId, maskedEmail, cbnCeiling }
   *
   * `cbnCeiling` says whether completing the challenge actually applies the CBN
   * ₦20,000 / 24-hour limit. It is only true for a genuine change of the registered
   * device; a step-up caused by PulsePay merely not recognising the request carries no
   * limit. The mobile screen had no notice at all, so customers who WERE capped were
   * never told — see the block in localAuth.ts that decides it.
   */
  | { type: 'device_conflict'; userId: string; maskedEmail?: string; cbnCeiling: boolean }
  /**
   * 403 EMAIL_NOT_VERIFIED. The account exists and the password was accepted; the
   * email was simply never confirmed. Reported as its own outcome so the customer
   * is sent to the code screen rather than being told their credentials are wrong.
   */
  | { type: 'email_unverified' }
  /**
   * 403 FACIAL_VERIFICATION_REQUIRED. Survives a password reset by design, so it
   * has to be handled at login — there is no other route past it.
   */
  | { type: 'facial_required'; userId: string; maskedEmail?: string };

/**
 * The four onboarding steps the server recognises.
 *
 * `PERSONAL` and `ADDRESS` were merged into `PROFILE`, but `buildOnboardingStatus`
 * on the server returns `user.onboardingStep` without normalising it — so a row
 * created before the merge still reports the old value. Posting to the old
 * endpoints answers 409 ONBOARDING_STEPS_MERGED, so the client has to fold the
 * legacy values itself or those customers get stuck on a step that no longer has
 * a screen.
 */
export type OnboardingStep = 'ACCOUNT' | 'VERIFY' | 'PROFILE' | 'COMPLETE';

export function normaliseOnboardingStep(value: unknown): OnboardingStep {
  switch (value) {
    case 'VERIFY':
      return 'VERIFY';
    case 'PERSONAL':
    case 'ADDRESS':
    case 'PROFILE':
      return 'PROFILE';
    case 'COMPLETE':
      return 'COMPLETE';
    default:
      return 'ACCOUNT';
  }
}

/** What `POST /api/auth/signup` returns on 201. */
export interface SignupResult {
  pendingVerification: boolean;
  /** True when an existing unverified account was continued rather than created. */
  resumed?: boolean;
  email: string;
  firstName?: string;
  onboardingStep?: string;
  verification: {
    email: { masked?: string; sent: boolean };
    phone: {
      masked?: string;
      sent: boolean;
      required: boolean;
      /** No SMS provider is configured and no sandbox code is available. */
      undeliverable?: boolean;
      /** Present only when the server has no SMS provider. Never in production. */
      sandboxCode?: string | null;
    };
  };
}

export interface VerifyEmailResult {
  onboardingStep: OnboardingStep;
  phoneVerificationRequired: boolean;
}

export interface VerifyPhoneResult {
  alreadyVerified: boolean;
  onboardingStep: OnboardingStep;
}

export interface ResendResult {
  channel: 'email' | 'phone';
  masked?: string;
  sent: boolean;
  undeliverable: boolean;
  sandboxCode?: string;
}

export interface SignupData {
  firstName: string;
  /** Optional, matching the web form. */
  middleName?: string;
  lastName: string;
  email: string;
  /**
   * REQUIRED. Mobile did not collect a phone number at all, while the server now
   * requires one — 9PSB cannot open a wallet without it, and signup used to accept
   * anything (including nothing) and fail much later at provisioning.
   */
  phone: string;
  password: string;
  /**
   * REQUIRED. The server rejects a signup without it and records the timestamp,
   * version and IP. The checkbox already existed on this screen; its value was
   * simply never sent.
   */
  termsAccepted: boolean;
  referralCode?: string;
}

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  /**
   * True when the cold-start session check could not reach the server.
   *
   * Distinct from `user === null`. A null user with this false means "signed out, show the
   * login form"; a null user with this true means "we still hold a session cookie but could
   * not verify it", which is a retry, not a sign-in. Routing on `user` alone is what put
   * customers on the login screen during API deploys with a valid session in the Keystore.
   */
  sessionCheckFailed: boolean;
  /** Re-run the cold-start session check. For the retry button on the launch screen. */
  retrySessionCheck: () => Promise<void>;
  /**
   * How old the data hydrated from disk at launch is, in milliseconds — or null when nothing
   * was hydrated (a first launch, a different customer, a snapshot too old to trust).
   *
   * Exposed so a screen painting a persisted balance can SAY it is a remembered figure until
   * the refetch confirms it. Null must render as no claim at all; rendering it as "0 seconds
   * ago" would assert freshness that was never established.
   */
  hydratedCacheAgeMs: number | null;
  biometricEnabled: boolean;
  login: (email: string, password: string) => Promise<LoginResult>;
  /** Returns the 201 body — the phone verification state lives in it. */
  signup: (data: SignupData) => Promise<SignupResult>;
  /** Backend: POST /api/auth/verify-otp with { email, code } */
  verifyOtp: (email: string, code: string) => Promise<VerifyEmailResult>;
  /** Backend: POST /api/auth/verify-phone with { email, code } */
  verifyPhone: (email: string, code: string) => Promise<VerifyPhoneResult>;
  /** Backend: POST /api/auth/resend-otp with { email, channel } */
  resendOtp: (email: string, channel: 'email' | 'phone') => Promise<ResendResult>;
  /**
   * Backend: POST /api/auth/reactivate with { otp, deviceId }.
   * The account comes from the session the password step created, so `userId` is
   * sent only so the server can refuse a mismatch.
   */
  reactivate: (userId: string, otp: string) => Promise<void>;
  logout: () => Promise<void>;
  /** Fails closed — see lib/appLock.ts. Never returns unlocked without an OS success. */
  biometricUnlock: () => Promise<BiometricUnlockOutcome>;
  /** Server-verified fallback, and the only unlock path on hardware without biometrics. */
  unlockWithPassword: (password: string) => Promise<PasswordUnlockResult>;
  /** Returns availability so the caller can explain why it could not be enabled. */
  enableBiometric: () => Promise<BiometricAvailability>;
  disableBiometric: () => Promise<void>;
  /**
   * Sign in with Face ID / fingerprint instead of a password.
   *
   * Distinct from `biometricUnlock`, and the distinction matters: that one lifts
   * the privacy lock over a session that already exists, and it cannot create one.
   * This exchanges a device-bound server-issued token — released by the OS only
   * after it authenticates the user — for a real session.
   */
  biometricLogin: () => Promise<BiometricLoginResult>;
  /** Enrol this device for quick sign-in. Requires a recent authenticated session. */
  enableBiometricLogin: () => Promise<BiometricLoginEnrolResult>;
  disableBiometricLogin: () => Promise<void>;
  refreshUser: () => Promise<void>;
  /**
   * Spend a pending Fin reset, if one is outstanding.
   *
   * Exposed for `AppLockGate`, which owns the moment the customer's own lock timeout expires and
   * they authenticate again — the exact event this was reported against: "you know how you set 1
   * minute, 5 minutes for your phone to lock, so when the time expires and you login again, if you
   * open Fin it should open a new chat session instead of coming into the old one."
   *
   * The gate cannot do the work itself: closing the thread needs `api` and the query client, and
   * the flag has to be spent in one place so the sign-in path and the unlock path cannot disagree.
   */
  resetFinThread: () => Promise<void>;
  verifyPin: (pin: string) => Promise<PinVerifyResult>;
}

/** Outcome of a biometric sign-in attempt. */
export type BiometricLoginResult =
  | { type: 'success' }
  /**
   * No usable credential on this device: nothing enrolled, or the OS refused to
   * release it (cancelled, failed, or the keystore entry invalidated because the
   * device's biometric enrolment changed).
   */
  /**
   * ...or the attempt never reached a verdict: no signal, a rate limit, a 5xx. The
   * enrolment is deliberately KEPT in that case, so `message` explains a temporary
   * failure rather than a withdrawn credential.
   */
  | { type: 'unavailable'; message?: string }
  /** The server refused the token. It has been discarded locally. */
  | { type: 'password_required'; message: string };

export type BiometricLoginEnrolResult =
  | { enrolled: true }
  | {
      enrolled: false;
      reason:
        | 'unsupported_platform'
        | 'no_hardware'
        | 'not_enrolled'
        | 'error'
        /** The Keychain/Keystore would not store the token behind an OS auth gate. */
        | 'keystore_refused'
        /** The session is too old to authorise minting a password-equivalent. */
        | 'step_up_required'
        | 'refused';
      message?: string;
    };

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [sessionCheckFailed, setSessionCheckFailed] = useState(false);
  /** Age of the launch-time disk hydration. See the note on the context type. */
  const [hydratedCacheAgeMs, setHydratedCacheAgeMs] = useState<number | null>(null);
  const [biometricEnabled, setBiometricEnabled] = useState(false);

  useEffect(() => {
    void initAuth();
  }, []);



  /**
   * Spend a pending Fin reset: close the server-side thread and drop the cached copy.
   *
   * Declared before its callers because it now has two of them. It used to live inline in
   * `settleAfterSignIn`, which meant a sign-in was the ONLY thing that could ever spend the
   * flag — fine for an expiry, and useless for the case customers actually meet. After hours
   * away with a live session there is no sign-in at all, so a flag set by an absence would have
   * sat unspent while the old thread rendered on top of it.
   */
  const resetFinThread = useCallback(async () => {
    await resetFinThreadIfFlagged({
      post: () => api.post('/api/ai/fin/conversation/new', {}),
      invalidate: () => queryClient.invalidateQueries({ queryKey: ['ai', 'fin', 'conversation'] }),
    });
  }, []);

  /**
   * Start a new conversation when the customer has been away long enough.
   *
   * ## Why this exists on top of the expiry path
   *
   * The expiry path was correct and did not fix the report, because the report was not about an
   * expiry. The session is `rolling: true` with a 7-day maxAge, and the app lock is a privacy
   * gate that leaves the cookie valid — so five hours away ends in a fingerprint prompt with the
   * session perfectly alive and nothing in the sign-out path ever running.
   *
   * The customer cannot tell that apart from being signed out, and should not have to. So the
   * trigger is the gap itself. `FIN_FRESH_THREAD_AFTER_MS` and the reasoning for its length are
   * in lib/finThreadReset.ts.
   *
   * Marked and then immediately spent, rather than left for a later sign-in: there may not BE a
   * later sign-in. If the POST fails because the session turned out to be dead after all, the
   * resulting 401 goes through `onSessionExpired`, which marks the flag again — so the two paths
   * back each other up instead of both needing to be right.
   */
  const resetFinThreadAfterAbsence = useCallback(async () => {
    const awaySince = await consumeFinAwaySince();
    if (!shouldStartFreshThreadAfterAbsence(awaySince)) return;
    await markFinNeedsFreshThread();
    await resetFinThread();
  }, [resetFinThread]);

  /*
   * Write the cache to disk when the app leaves the foreground.
   *
   * The last useful moment: whatever is in memory now is what the next launch would like to
   * paint with, and backgrounding is the cheapest time to spend a serialise — the customer is
   * no longer looking at a frame we could drop.
   *
   * Keyed on `user?.id` so the snapshot is always stamped with its owner, and the effect
   * re-subscribes across a sign-in rather than capturing a stale id in the closure. Nothing is
   * written when there is no user, which is what keeps a signed-out app from leaving a cache
   * behind for the next person to hold the handset.
   */
  useEffect(() => {
    const userId = user?.id;
    if (!userId) return;
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'background' || next === 'inactive') {
        void saveQueryCache(userId);
        /*
         * Stamp the departure, so the gap can be measured if and when they come back.
         *
         * Written on `inactive` as well as `background` because iOS reports `inactive` for a
         * genuine departure too, and missing the stamp would mean measuring nothing at all. A
         * spurious `inactive` — the notification shade, a permission dialog — is harmless here:
         * the threshold is thirty minutes, so a blip cannot cross it, and the stamp is
         * overwritten by the next real departure.
         */
        void markFinAwaySince();
      } else if (next === 'active') {
        // Back in the foreground. Long enough away, and Fin starts a new conversation.
        void resetFinThreadAfterAbsence();
      }
    });
    return () => sub.remove();
  }, [user?.id, resetFinThreadAfterAbsence]);

  /**
   * Restore the session at cold start.
   *
   * ## What was wrong
   *
   * This was one `Promise.all` in a `try` with a bare `catch { await clearSession() }`,
   * and both halves of that were bugs:
   *
   *   - **Any** failure signed the customer out. Opening the app with no signal, or
   *     during an API deploy, or on a 502 from the proxy, deleted a session that was
   *     still perfectly valid on the server. Nothing had rejected them; the request
   *     simply had not arrived. This is the "it makes me sign in again for no
   *     reason" report, and it is why the session must only be cleared on a 401 —
   *     see lib/authFailure.ts.
   *   - The two reads were a single unit, so when `/api/auth/me` failed the
   *     biometric preference was never loaded either. That flag is what puts the
   *     "Use biometrics" option on the lock screen, so a failed refresh also
   *     silently turned the lock screen into password-only.
   *
   * The preference is now read independently and first, because it is local, cannot
   * fail for network reasons, and is needed whether or not the profile loads.
   */
  const initAuth = async () => {
    const bioPref = await preferenceStore
      .get(PREFERENCE_KEYS.biometricPreferred)
      .catch(() => null);
    setBiometricEnabled(bioPref === 'true');

    try {
      /*
       * ── BOUNDED, so `isLoading` cannot outlive the launch reveal by forty seconds ──
       *
       * `LaunchReveal` gives up waiting for this check at `LAUNCH_AUTH_WAIT_CEILING_MS` (4s) and
       * dissolves regardless. `isLoading` only clears in the `finally` below, so on the ordinary
       * 45s request budget the two were ~41s apart — and what a customer looked at for those 41s
       * was `app/index.tsx`'s flat, wordless canvas.
       *
       * A timeout here is a transport failure, NOT a 401: `shouldClearStoredSession` is false for
       * it, so the branch below KEEPS the session and the customer lands on the retry screen still
       * signed in. See LAUNCH_SESSION_CHECK_TIMEOUT_MS for the full trade-off.
       */
      const me = await api.get<User>('/api/auth/me', {
        timeoutMs: LAUNCH_SESSION_CHECK_TIMEOUT_MS,
      });
      setUser(me);
      setSessionCheckFailed(false);

      /*
       * ── The launch window, finally used ───────────────────────────────────────
       *
       * Two things happen here, and both exploit the same fact: `LaunchReveal` is still on
       * screen and will be for a while yet — it cannot begin handing off before its
       * animation reaches ~1.56s, then cross-fades for 300ms.
       *
       * Until now that second was dead time. `app/index.tsx` routes on `user`, so the
       * dashboard did not mount — and therefore did not start its six requests — until the
       * curtain was already lifting. The requests were concurrent with each other all along;
       * they simply all began at the worst possible moment. That is the "loads in pieces"
       * report.
       *
       *   1. HYDRATE from the last session's snapshot, so the dashboard's first render has
       *      a real balance in it rather than a grey box. Awaited, because it must land
       *      BEFORE the screen mounts to be worth anything — and it is a single AsyncStorage
       *      read guarded by its own try/catch, so it cannot fail the launch.
       *   2. PREFETCH the first-viewport queries, deliberately NOT awaited. They then run
       *      alongside the animation instead of after it.
       *
       * Order matters: hydrate first so the prefetch's results overwrite stale entries
       * rather than racing them.
       */
      const age = await hydrateQueryCache(me.id);
      setHydratedCacheAgeMs(age);
      void prefetchDashboard(queryClient);

      /*
       * A cold start is an absence too — and the longest kind.
       *
       * The foreground listener below cannot cover this: the process was killed, so no `active`
       * transition is coming and nothing is subscribed to hear one. The departure stamp is
       * persisted precisely so it survives that, and this is where it gets read.
       *
       * Note where this sits: the session is ALIVE here (`/api/auth/me` just succeeded). The
       * dead-session case is handled in the catch below. Between the two, every way of arriving
       * at the app after a long gap now starts a new conversation.
       */
      void resetFinThreadAfterAbsence();

      /*
       * Migrate an install that predates bearer auth.
       *
       * The app is holding a cookie that just worked, so the exchange needs no
       * password and the customer sees nothing — which is the whole requirement:
       * nobody is signed out by this deploy. Returns early and cheaply once a live
       * pair is held, so this is a no-op on every subsequent launch.
       */
      void enrolBearerTokens().catch(() => {});
    } catch (err) {
      if (shouldClearStoredSession(err)) {
        // A real 401: the server has ended this session. Forget the cookie so the
        // next start does not present a credential that cannot work.
        await clearSession();
        setSessionCheckFailed(false);
        /*
         * ── THE EXPIRY NOBODY WAS WATCHING ────────────────────────────────────
         *
         * This is where the reported bug actually lived, and why fixing every sign-in path
         * did not fix it.
         *
         * The flag was only ever set by the `onSessionExpired` handler below, which fires on
         * a 401 observed WHILE THE APP IS OPEN. But the report is "after many minutes and
         * hour out from the app" — and a customer who is out of the app is not receiving
         * 401s. The session dies server-side with nothing running to notice, the process is
         * long gone, and the next thing that happens is this cold start. So the expiry that
         * matters most was the one expiry that never marked anything, every sign-in
         * afterwards found no flag to spend, and Fin replayed yesterday's thread no matter
         * which credential was used. That is the exact shape of "I told him to fix this yet
         * he hasn't": the sign-in half was correct and the marking half had a hole in it.
         *
         * Ordered after `clearSession()` to match the expiry handler, though it matters less
         * here — `clearSession` drops the cookie and the token pair and does not touch
         * preferences, so the flag would survive either way. Kept in the same order so the
         * two sites cannot be read as disagreeing about whether it is safe.
         */
        await markFinNeedsFreshThread();
      } else {
        /*
         * The cookie survives — but that was not enough on its own.
         *
         * Keeping the credential fixed the destructive half of this bug. It did not fix
         * what the customer experiences, because `app/index.tsx` routes on `user`, and
         * `user` is null either way. So a 502 during a deploy, or a launch with no signal,
         * still put them on the sign-in screen typing a password they did not need — which
         * is indistinguishable from having been signed out, and is the remaining half of
         * the "it makes me sign in again for no reason" report.
         *
         * This flag is the difference between "there is no session" and "we could not ask".
         * Only the first is grounds for showing a login form.
         */
        setSessionCheckFailed(true);
      }
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Try the session check again, for the retry affordance on the launch screen.
   *
   * ## Why it no longer touches either flag
   *
   * It used to do `setIsLoading(true); setSessionCheckFailed(false)` first, on the reasoning that
   * "the caller does not have to model a third retrying state of its own". But `ConnectionRetry`
   * ALREADY models one — it has its own `retrying` state and its own `'Trying…'` label — and
   * flipping `isLoading` back to true sent `app/index.tsx` straight back into its `isLoading`
   * branch, which UNMOUNTED `ConnectionRetry` and put the blank canvas back.
   *
   * So the customer never saw `'Trying…'`, and every retry was another wordless wait of up to the
   * whole request budget. The one control on the screen appeared to do nothing.
   *
   * Clearing `sessionCheckFailed` early is worse still: with the flag false and `user` still null,
   * `index.tsx` falls through to `<Redirect href="/(auth)/login" />` — a password form, which is
   * precisely the outcome this whole flag exists to prevent, and it would fire mid-retry.
   *
   * Neither flag is needed here. `initAuth` sets both correctly on every outcome: `setUser(me)` +
   * `setSessionCheckFailed(false)` on success, `setSessionCheckFailed(true)` on a transport
   * failure or 5xx, and `setIsLoading(false)` in its `finally`. `isLoading` is already false by
   * the time this screen is mounted at all, so leaving it alone keeps `ConnectionRetry` mounted
   * for the whole attempt — which is the only way its own label can ever be read.
   */
  const retrySessionCheck = useCallback(async () => {
    await initAuth();
  }, []);

  const refreshUser = useCallback(async () => {
    try {
      const me = await api.get<User>('/api/auth/me');
      setUser(me);
    } catch {}
  }, []);

  /**
   * Everything that must happen on the far side of ANY successful sign-in.
   *
   * ## Why this is one function now
   *
   * There are four ways to complete a sign-in — password, biometric, OTP challenge, device
   * reactivation — and this settle-up lived inline in exactly one of them. `biometricLogin`
   * had neither half of it, which produced the reported bug directly:
   *
   * > "FIN is still showing last conversations after many minutes and hour out from the app.
   * >  After session expired and I put new password or biometric I should see new chat
   * >  session instead of old ones"
   *
   * Fin's thread lives on the SERVER, keyed on `user_id AND closed_at IS NULL` — nothing about
   * a session is in that predicate, so it survives any number of logouts and every cache
   * clear. The only reset is `POST /api/ai/fin/conversation/new`, and it cannot be called at
   * expiry because the session is precisely what has stopped being accepted. So expiry leaves
   * a flag and the next sign-in spends it. A sign-in path that does not spend it leaves the
   * customer looking at yesterday's conversation, and quick sign-in is the path most people
   * use.
   *
   * The latch reset matters just as much and was missing from the same path: `sessionExpiry`
   * latches so a burst of simultaneous 401s produces one announcement, and until it is
   * re-armed the NEXT expiry is swallowed — no logout, no redirect, and no Fin flag either.
   * So a customer who signed in with Face ID got no session handling at all on the following
   * expiry.
   *
   * Extracted rather than copied four times because the first copy is how this happened.
   */
  const settleAfterSignIn = useCallback(() => {
    // Re-arm the expiry announcement for this process.
    resetSessionExpiryLatch();

    void resetFinThread();
  }, []);


  const login = useCallback(async (email: string, password: string): Promise<LoginResult> => {
    const deviceId = await getOrCreateDeviceId();

    /*
     * Clear the cache on the way IN as well as on the way out.
     *
     * Signing out is not the only way a session ends. A crash, the OS killing the app,
     * or a session expiring server-side all leave cached responses behind that were
     * fetched as somebody else — and on a shared handset the next customer's first
     * screen would be rendered from them. Clearing here means the first thing a
     * customer sees can only have been fetched as that customer.
     *
     * Before the network call, so a slow login cannot show stale data in the meantime.
     */
    await clearQueryCacheForAuthChange();

    // Use apiFetch so we can inspect the raw HTTP status code.
    // The backend returns 202 for REQUIRES_REACTIVATION (not a throw),
    // so we cannot use api.post which would treat 202 as success silently.
    const response = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, deviceId }),
    });

    let body: Record<string, unknown> = {};
    try {
      body = await response.json();
    } catch {}

    if (response.status === 202) {
      // Backend: { code: "REQUIRES_REACTIVATION", userId, maskedEmail, message }
      if (body?.code === 'REQUIRES_REACTIVATION') {
        return {
          type: 'device_conflict',
          userId: String(body.userId ?? ''),
          maskedEmail: body.maskedEmail as string | undefined,
          // Absent on an older server build; read as "limit applies", which matches the
          // server's own default for a challenge issued before the field existed.
          /*
           * Requires an explicit `true`.
           *
           * This was `body.cbnCeiling !== false`, which defaults a MISSING field to
           * true — so any response that did not carry it (an older server build, a
           * proxy dropping it, an error path) made the reactivate screen announce a
           * CBN regulatory downgrade and a \u20a620,000 daily ceiling that had not
           * been applied to anything. That is the false notice customers hit after
           * simply logging out and back in.
           *
           * Defaulting to false is the right direction: the server sets this flag
           * explicitly whenever the ceiling really applies, and wrongly telling
           * somebody their account has been restricted is worse than staying quiet
           * about a limit they will be told about at the point it bites.
           */
          cbnCeiling: body.cbnCeiling === true,
        };
      }
    }

    if (!response.ok) {
      // Check for OTP indicator in error body
      if (
        body?.requiresOtp ||
        body?.otpRequired ||
        body?.otpSent
      ) {
        return { type: 'otp_required' };
      }

      /*
       * These two 403s are not authentication failures, they are unfinished steps
       * with a specific destination. Letting them throw means the customer is shown
       * "we could not sign you in" for a problem that has an obvious next action,
       * and in the facial case no way at all to proceed — the requirement outlives
       * a password reset, so login is the only place it can be cleared from.
       */
      if (response.status === 403 && body?.code === 'EMAIL_NOT_VERIFIED') {
        return { type: 'email_unverified' };
      }
      if (response.status === 403 && body?.code === 'FACIAL_VERIFICATION_REQUIRED') {
        return {
          type: 'facial_required',
          userId: String(body.userId ?? ''),
          maskedEmail: body.maskedEmail as string | undefined,
        };
      }

      throw new ApiError(
        (body?.message as string) || (body?.error as string) || `Login failed (${response.status})`,
        response.status,
        body,
      );
    }

    // 200 success — check body flags before declaring success
    if (body?.requiresOtp || body?.otpRequired || body?.otpSent) {
      return { type: 'otp_required' };
    }
    if (body?.code === 'REQUIRES_REACTIVATION') {
      return {
        type: 'device_conflict',
        userId: String(body.userId ?? ''),
        maskedEmail: body.maskedEmail as string | undefined,
        /*
           * Requires an explicit `true`.
           *
           * This was `body.cbnCeiling !== false`, which defaults a MISSING field to
           * true — so any response that did not carry it (an older server build, a
           * proxy dropping it, an error path) made the reactivate screen announce a
           * CBN regulatory downgrade and a \u20a620,000 daily ceiling that had not
           * been applied to anything. That is the false notice customers hit after
           * simply logging out and back in.
           *
           * Defaulting to false is the right direction: the server sets this flag
           * explicitly whenever the ceiling really applies, and wrongly telling
           * somebody their account has been restricted is worse than staying quiet
           * about a limit they will be told about at the point it bites.
           */
          cbnCeiling: body.cbnCeiling === true,
      };
    }

    /*
     * Store this device's HMAC request-signing secret, returned exactly once by
     * the server at the moment it bound this device — see
     * lib/requestSigning.ts and api-server/src/requestSigning.ts. Best-effort:
     * a missing secret (an older server) or a write failure both leave
     * requests going out unsigned, which the server accepts.
     */
    const signingSecret = body?.requestSigningSecret as string | undefined;
    if (signingSecret) await storeSigningSecret(signingSecret);

    /*
     * Trade the freshly-issued cookie for a bearer token pair.
     *
     * Here rather than in `apiFetch`, because this is the moment a session
     * demonstrably exists. Best-effort and never awaited for its result: a
     * deployment that cannot issue tokens answers 503 and the app carries on with
     * the cookie, which is the credential it has always used. Nothing about sign-in
     * depends on this succeeding.
     */
    void enrolBearerTokens().catch(() => {});

    if (body?.user) setUser(body.user as User);
    else await refreshUser();

    /*
     * ── A NEW SESSION, SO RE-ARM AND SETTLE UP ─────────────────────────────────────
     *
     * `resetSessionExpiryLatch` matters: expiry is announced at most once per process so
     * a burst of simultaneous 401s produces one logout rather than five. Without
     * re-arming here, a customer who signed back in would be immune to the NEXT expiry
     * for the lifetime of the process — the latch would still be closed from last time,
     * and they would be back to the stranded-screen behaviour this replaced.
     *
     * The Fin reset is deliberately best-effort and not awaited for its result. Starting
     * a fresh assistant thread is a nicety; a sign-in that fails because the AI service
     * is down is not. The flag has already been consumed either way, so a failure means
     * one stale thread rather than a reset that retries on every future login.
     */
    settleAfterSignIn();

    return { type: 'success' };
  }, [refreshUser, settleAfterSignIn]);

  /**
   * Sign in with the device's biometrics instead of a password.
   *
   * The biometric is enforced by the OPERATING SYSTEM, not by this function:
   * `readBiometricToken()` asks the Keychain / Keystore for a value stored with
   * `requireAuthentication: true`, so the platform refuses to release it until it
   * has authenticated the user itself. No token means no request to make. See
   * lib/biometricLogin.ts for why a boolean from `expo-local-authentication`
   * could not be used for this on its own.
   *
   * Every failure resolves to a result rather than throwing, because the caller's
   * response to all of them is identical — show the password form — and an
   * exception would make a cancelled Face ID prompt look like a fault.
   */
  const biometricLogin = useCallback(async (): Promise<BiometricLoginResult> => {
    const deviceId = await getOrCreateDeviceId();

    // This is the line that raises the OS prompt.
    const token = await readBiometricToken();
    if (!token) return { type: 'unavailable' };

    // Same reason as the password path: an auth boundary must not inherit a cache.
    // Quick sign-in is the most likely route back in on a shared handset.
    await clearQueryCacheForAuthChange();

    const response = await apiFetch('/api/auth/biometric/login', {
      method: 'POST',
      body: JSON.stringify({ token, deviceId }),
    });

    let body: Record<string, unknown> = {};
    try {
      body = await response.json();
    } catch {}

    if (!response.ok) {
      /*
       * Forget the token only when the server actually refused it.
       *
       * A 401 or 403 means this copy is spent or was revoked — the server rotates on
       * every redemption and revokes on a credential change, suspension or device
       * mismatch — so keeping it would offer a button that authenticates the
       * customer and then fails.
       *
       * This used to delete the token on EVERY non-2xx, which is the "biometric
       * stops working later" bug: the route sits behind the auth rate limiter, so
       * two quick taps returned 429 and permanently un-enrolled the device. A
       * transient 500 during a deploy did the same. In both cases the credential was
       * still valid and the customer was never told a switch had turned itself off.
       * See lib/authFailure.ts.
       */
      if (shouldForgetBiometricCredentialForStatus(response.status)) {
        await clearBiometricToken().catch(() => {});
        return {
          type: 'password_required',
          message: (body?.message as string) || 'Please sign in with your password.',
        };
      }
      // Keep the enrolment; this attempt simply did not get through.
      return {
        type: 'unavailable',
        message: (body?.message as string) || transientFailureMessage({ status: response.status }),
      };
    }

    /*
     * Store the ROTATED token. Rotation is what makes a captured token
     * unreplayable, so the replacement has to be persisted or quick sign-in works
     * exactly once. `persistRotatedToken` discards the credential entirely if the
     * write fails, which degrades to the password rather than to a broken button.
     */
    const rotated = body?.biometricToken as string | undefined;
    const email = (body?.email as string | undefined) ?? '';
    if (rotated) await persistRotatedToken(rotated, email);
    else await clearBiometricToken().catch(() => {});

    // Same request-signing secret as an ordinary login — biometric sign-in
    // still binds a device, so it still gets one.
    const signingSecret = body?.requestSigningSecret as string | undefined;
    if (signingSecret) await storeSigningSecret(signingSecret);

    /*
     * Trade the freshly-issued cookie for a bearer token pair.
     *
     * Here rather than in `apiFetch`, because this is the moment a session
     * demonstrably exists. Best-effort and never awaited for its result: a
     * deployment that cannot issue tokens answers 503 and the app carries on with
     * the cookie, which is the credential it has always used. Nothing about sign-in
     * depends on this succeeding.
     */
    void enrolBearerTokens().catch(() => {});

    setUser(body as unknown as User);
    /*
     * The settle-up, which this path was missing entirely — the bug behind "Fin is still
     * showing last conversations". See `settleAfterSignIn`.
     */
    settleAfterSignIn();
    return { type: 'success' };
  }, [settleAfterSignIn]);

  /**
   * Turn quick sign-in on for this device.
   *
   * Order matters: the server issues the token first, and it is only stored if the
   * Keychain accepts `requireAuthentication`. If the platform refuses that — an
   * Android device with no secure lock screen — the token is NOT kept in
   * unprotected storage as a consolation. A password-equivalent readable without
   * authentication is worse than not having the feature, so the enrolment is
   * revoked server-side and the customer keeps using their password.
   */
  const enableBiometricLogin = useCallback(async (): Promise<BiometricLoginEnrolResult> => {
    const availability = await checkBiometricAvailability();
    if (!availability.available) return { enrolled: false, reason: availability.reason };

    const deviceId = await getOrCreateDeviceId();
    try {
      const issued = await api.post<{ token: string; expiresAt: string }>(
        '/api/auth/biometric/enroll',
        { deviceId },
      );
      const stored = await storeBiometricToken(issued.token, user?.email ?? '');
      if (!stored) {
        // Do not leave a live server-side credential with no protected local copy.
        await api.post('/api/auth/biometric/revoke', {}).catch(() => {});
        return { enrolled: false, reason: 'keystore_refused' };
      }
      return { enrolled: true };
    } catch (err: any) {
      /*
       * `requireRecentActivity` refuses when the session is too old to authorise this.
       * Surfaced distinctly so the screen can ask for the password instead of reporting a
       * generic failure.
       *
       * This checked for 403. The server sends 401 (`security.ts`, requireRecentActivity),
       * so the branch never ran and enrolling biometrics after five minutes idle reported a
       * bare 'refused' — the screen then said enrolment had failed rather than asking for
       * the password that would have completed it. `isStepUpRequired` keys on the code and
       * accepts either status, so this cannot drift again.
       */
      if (isStepUpRequired(err)) {
        return { enrolled: false, reason: 'step_up_required' };
      }
      return { enrolled: false, reason: 'refused', message: err?.message };
    }
  }, [user?.email]);

  /** Turn quick sign-in off, locally and on the server. */
  const disableBiometricLogin = useCallback(async () => {
    await clearBiometricToken().catch(() => {});
    await api.post('/api/auth/biometric/revoke', {}).catch(() => {});
  }, []);

  /**
   * Create the account, and RETURN the server's response.
   *
   * This previously returned `Promise<void>`, discarding the whole 201 body. That
   * one detail made mobile onboarding impossible to finish, because the body is
   * where the server states whether a phone code was actually delivered:
   *
   *   verification.phone = { required, masked, sent, undeliverable, sandboxCode }
   *
   * Phone verification is mandatory (`phoneVerificationEnforced()` always returns
   * true), and `advanceIfContactsVerified` will not move the customer past VERIFY
   * until both channels are confirmed. So without this body the app could not tell
   * the customer which number to check, could not know an SMS had failed, and in a
   * sandbox without an SMS provider could not show the test code — leaving signup
   * as a dead end where every later step answers 409 VERIFY_CONTACTS_FIRST.
   */
  const signup = useCallback(async (data: SignupData): Promise<SignupResult> => {
    const deviceId = await getOrCreateDeviceId();
    return api.post<SignupResult>('/api/auth/signup', { ...data, deviceId });
  }, []);

  /**
   * Verify the EMAIL code. Backend: POST /api/auth/verify-otp { email, code }.
   *
   * The response is a flat safe-user object with `onboardingStep` and
   * `phoneVerificationRequired` alongside it — there is no `{ user: ... }` wrapper,
   * which is why the old `result.user` check always missed and fell through to a
   * second network call. Both fields are returned so the caller can route to the
   * phone step instead of dropping the customer on the dashboard mid-onboarding.
   */
  const verifyOtp = useCallback(
    async (email: string, code: string): Promise<VerifyEmailResult> => {
      /*
       * An auth boundary, so the cache is emptied first — same as `login` and
       * `biometricLogin`.
       *
       * This endpoint CREATES A SESSION, which makes it a way into the app that was not
       * covered. In practice it is reached from signup, where `login` has usually cleared
       * already, but "usually" is the wrong standard for a guard against showing one
       * customer another's balance. Every path that ends with a session gets the same
       * treatment, so none of them depends on the others having run.
       */
      await clearQueryCacheForAuthChange();
      const result = await api.post<Record<string, unknown>>('/api/auth/verify-otp', {
        email,
        code,
      });

      // The endpoint creates the session, so the user is now signed in.
      setUser(result as unknown as User);
      /*
       * A completed OTP challenge is a sign-in like any other, so it settles up like one. This
       * is the path a customer takes when logging in from a new device after an expiry, which
       * is exactly when a fresh Fin thread is wanted.
       */
      settleAfterSignIn();

      return {
        onboardingStep: normaliseOnboardingStep(result.onboardingStep),
        phoneVerificationRequired: result.phoneVerificationRequired === true,
      };
    },
    [settleAfterSignIn],
  );

  /**
   * Verify the PHONE code. Backend: POST /api/auth/verify-phone.
   *
   * Takes `email` because the phone can legitimately be verified before the email,
   * at which point there is no session yet and the server has no other way to
   * identify the account.
   *
   * Note the deliberate asymmetry with verify-otp: this endpoint does NOT remap
   * `NO_CODE`/`EXPIRED` to `OTP_EXPIRED`, so callers must handle the raw codes.
   */
  const verifyPhone = useCallback(
    async (email: string, code: string): Promise<VerifyPhoneResult> => {
      const result = await api.post<Record<string, unknown>>('/api/auth/verify-phone', {
        email,
        code,
      });
      await refreshUser();
      return {
        alreadyVerified: result.alreadyVerified === true,
        onboardingStep: normaliseOnboardingStep(result.onboardingStep),
      };
    },
    [refreshUser],
  );

  /**
   * Re-issue a code on either channel. Backend: POST /api/auth/resend-otp.
   *
   * Issuing supersedes any outstanding code for that channel, so a customer who
   * requests a new one cannot then succeed with the old one.
   */
  const resendOtp = useCallback(
    async (email: string, channel: 'email' | 'phone'): Promise<ResendResult> => {
      const result = await api.post<Record<string, unknown>>('/api/auth/resend-otp', {
        email,
        channel,
      });
      return {
        channel,
        masked: typeof result.masked === 'string' ? result.masked : undefined,
        sent: result.sent === true,
        undeliverable: result.undeliverable === true,
        sandboxCode:
          typeof result.sandboxCode === 'string' ? result.sandboxCode : undefined,
      };
    },
    [],
  );

  /**
   * Backend: POST /api/auth/reactivate
   * Body: { otp, deviceId } — plus the userId login handed us, which the server
   * checks against its own session rather than trusting.
   *
   * This depends on the session cookie login stored (see lib/api.ts): the server
   * will not reactivate an account on the strength of an id in a request body.
   */
  const reactivate = useCallback(async (userId: string, otp: string) => {
    const deviceId = await getOrCreateDeviceId();
    // Creates a session, so it is an auth boundary — cleared before the request, like
    // `login`, `biometricLogin` and `verifyOtp`.
    await clearQueryCacheForAuthChange();
    const result = await api.post<Record<string, unknown>>('/api/auth/reactivate', {
      userId,
      otp,
      deviceId,
    });
    // Same request-signing secret as an ordinary login — device reactivation
    // is a device (re)bind exactly like login's, so it gets a fresh one too.
    const signingSecret = result?.requestSigningSecret as string | undefined;
    if (signingSecret) await storeSigningSecret(signingSecret);

    /*
     * Trade the freshly-issued cookie for a bearer token pair.
     *
     * Here rather than in `apiFetch`, because this is the moment a session
     * demonstrably exists. Best-effort and never awaited for its result: a
     * deployment that cannot issue tokens answers 503 and the app carries on with
     * the cookie, which is the credential it has always used. Nothing about sign-in
     * depends on this succeeding.
     */
    void enrolBearerTokens().catch(() => {});

    if (result?.user) setUser(result.user as User);
    else await refreshUser();

    /*
     * The fourth sign-in path. `settleAfterSignIn`'s docblock has named four all along —
     * password, biometric, OTP challenge, device reactivation — and this one was the copy
     * that never got made, which is the failure mode that docblock warns about.
     *
     * It matters more here than anywhere, not less: reactivation is by definition an account
     * that has been dormant, so its Fin thread is the stalest one in the system and its
     * expiry latch has been sitting closed for however long the account was away.
     */
    settleAfterSignIn();
  }, [refreshUser, settleAfterSignIn]);

  const logout = useCallback(async () => {
    /*
     * Unregister the device BEFORE the session is destroyed.
     *
     * The endpoint is authenticated, so it has to happen while the cookie is still
     * valid — after `clearSession()` the request would 401 and the device would stay
     * attached to this account.
     *
     * It matters on a shared handset. Expo issues one push token per install, so
     * without this the next person to sign in inherits a row still pointing at the
     * previous customer until their own registration reassigns it — and in the gap,
     * this phone would be delivered someone else's transaction alerts.
     *
     * Best-effort: a failure here must not prevent signing out. The server-side
     * reassignment on the next registration is the backstop.
     */
    /*
     * Both best-effort calls are TIME-BOXED, because everything below them is the part
     * that actually protects the customer.
     *
     * They were awaited with no timeout, so on a dead or slow connection the session
     * teardown, the cache clear and `setUser(null)` all waited behind them — leaving the
     * previous customer's name, balance and account number on screen for as long as the
     * network took to give up. Signing out is not something a customer should be able to
     * watch fail.
     *
     * Three seconds each: enough for these to succeed on a working 3G connection, short
     * enough that a broken one does not hold the sign-out open. Both already have
     * server-side backstops — the push row is reassigned on the next registration, and the
     * session cookie is destroyed locally regardless of whether the server agreed.
     */
    const withTimeout = <T,>(p: Promise<T>, ms = 3000) =>
      Promise.race([p, new Promise<void>((resolve) => setTimeout(resolve, ms))]);

    try {
      const token = await withTimeout(getCachedPushToken());
      if (token) await withTimeout(api.delete('/api/push/expo-token', { token }));
    } catch {}
    try {
      await withTimeout(api.post('/api/auth/logout'));
    } catch {}
    await clearSession();
    /*
     * Drop every cached response. This was missing entirely, and its absence was a
     * cross-customer data leak.
     *
     * The QueryClient is a module-level singleton that outlives every navigation and
     * every auth transition, so signing out left customer A's account number, wallet
     * balance, transactions and notifications sitting in memory. With the 5-minute
     * default `gcTime` and a 10-minute `staleTime` on `['virtual-account']`, customer B
     * signing in on the same handset within that window saw A's account number rendered
     * immediately, from cache, with no refetch.
     *
     * It is also how a retired provider's account survives a migration: the server
     * begins returning the correct 9PSB account and a long-lived session keeps showing
     * the old Wema one.
     *
     * See lib/queryClient.ts. Placed after `clearSession()` so that anything the cancel
     * step aborts cannot re-authenticate and refill the cache on its way out.
     */
    await clearQueryCacheForAuthChange();
    /*
     * The biometric sign-in credential deliberately SURVIVES a logout.
     *
     * Signing out and then getting back in with Face ID is the entire point of the
     * feature — clearing it here would mean quick sign-in only ever worked until
     * the first deliberate logout, i.e. never in the situation customers actually
     * want it. `clearCustomerSession()` keeps the device id for a related reason.
     *
     * It stays safe because the credential is not readable by holding the handset:
     * the Keychain / Keystore will not release it until the OS has authenticated
     * the user, and both platforms invalidate the entry when the device's biometric
     * enrolment changes — so a new fingerprint added by somebody else destroys it
     * rather than inheriting it. Turning quick sign-in off is a separate, explicit
     * action (`disableBiometricLogin`), which is where a customer handing on a
     * phone should go, and any credential change revokes it server-side anyway.
     */
    setUser(null);
  }, []);

  /**
   * ── THE SESSION DIED WHILE THE APP WAS OPEN ────────────────────────────────────
   *
   * The one case nothing used to handle. A cold start with a dead session redirects to
   * login, and a session that dies while the app lock is up is caught by the unlock — but a
   * plain mid-session 401 did nothing at all. `lib/api.ts` refreshed once, retried once,
   * then threw, and the customer was left on a screen where every tap failed, with no
   * sign-in prompt and no way out but killing the app.
   *
   * Subscribed here because this is the only place that owns both `logout()` and the
   * router, and declared AFTER `logout` because it closes over it. `lib/api.ts` only
   * reports — see `lib/sessionExpiry.ts` for why the two halves are separate, and why the
   * report is de-duplicated before it reaches this handler.
   *
   * Three things happen, in this order, and the order matters:
   *
   *   1. `logout()` — clears the session, the tokens and the query cache. First, so the
   *      login screen cannot render against a half-signed-in state and no persisted cache
   *      is left holding the previous customer's balances.
   *   2. Mark Fin for a fresh thread. AFTER the logout, because `logout` clears
   *      preferences and would wipe the flag if it were set first.
   *   3. `router.replace` to login — replace, not push, so the dead screen cannot be
   *      reached again with a back gesture.
   *
   * The customer reaches Home without this doing anything more: signing in goes through
   * `app/index.tsx`, which redirects to `/(tabs)`.
   */
  useEffect(() => {
    return onSessionExpired(() => {
      void (async () => {
        try {
          await logout();
          await markFinNeedsFreshThread();
        } finally {
          /*
           * In `finally` so a failure anywhere above still gets the customer to a screen
           * they can act on. A logout that throws must not strand them on the screen the
           * expiry was discovered on — that is the defect this handler exists for.
           */
          router.replace('/(auth)/login');
        }
      })();
    });
  }, [logout]);

  /**
   * Ask the OS to authenticate the holder of the device.
   *
   * Delegates to `lib/appLock`, which fails CLOSED. The previous implementation
   * here returned `true` — unlocked — when running on web, when the device had no
   * enrolled biometric, and inside a bare `catch`. Any of those three defeated the
   * lock entirely, which made the fingerprint prompt decoration rather than a
   * control. See the docblock in lib/appLock.ts.
   *
   * The outcome is returned in full rather than as a boolean so the unlock screen
   * can distinguish "cancelled, offer the password" from "no hardware, go straight
   * to the password" and say something accurate.
   */
  const biometricUnlock = useCallback(async (): Promise<BiometricUnlockOutcome> => {
    return attemptBiometricUnlock();
  }, []);

  /**
   * Unlock with the account password.
   *
   * The fallback for every non-success biometric outcome, and the only unlock path
   * that exists on hardware without biometrics. Verified by the SERVER — the
   * device is never the judge of whether a password is correct, and the endpoint
   * shares the account's failed-attempt counter and 24-hour lockout, so this
   * cannot be used to brute-force around the login limiter.
   */
  const unlockWithPassword = useCallback(async (password: string): Promise<PasswordUnlockResult> => {
    try {
      const res = await api.post<{ valid?: boolean }>('/api/auth/verify-password', { password });
      return res?.valid === true
        ? { unlocked: true }
        : { unlocked: false, message: 'That password is incorrect.' };
    } catch (err) {
      if (err instanceof ApiError) {
        const data = (err.data ?? {}) as Record<string, unknown>;
        // The session died while the app was locked; the customer has to sign in
        // again rather than being told their password is wrong.
        if (err.status === 401 && data.code === 'SESSION_IDLE_EXPIRED') {
          return { unlocked: false, sessionExpired: true, message: 'Your session expired. Please sign in again.' };
        }
        if (data.code === 'LOGIN_BLOCKED') {
          return {
            unlocked: false,
            blocked: true,
            message: typeof data.message === 'string' ? data.message : 'Too many attempts.',
          };
        }
        return {
          unlocked: false,
          message: typeof data.message === 'string' ? data.message : err.message,
          attemptsRemaining: typeof data.attemptsRemaining === 'number' ? data.attemptsRemaining : undefined,
        };
      }
      return { unlocked: false, message: 'We could not verify your password. Check your connection.' };
    }
  }, []);

  /**
   * Record the customer's preference for the biometric prompt.
   *
   * Deliberately gated on the OS actually offering biometrics. Storing `true` on a
   * device with nothing enrolled would show a "Biometric unlock: On" row that does
   * nothing — which is how the web app's inert toggle came to overstate the
   * customer's security posture.
   */
  const enableBiometric = useCallback(async (): Promise<BiometricAvailability> => {
    const availability = await checkBiometricAvailability();
    if (!availability.available) return availability;
    await preferenceStore.set(PREFERENCE_KEYS.biometricPreferred, 'true');
    setBiometricEnabled(true);
    return availability;
  }, []);

  const disableBiometric = useCallback(async () => {
    await preferenceStore.set(PREFERENCE_KEYS.biometricPreferred, 'false');
    setBiometricEnabled(false);
  }, []);

  /**
   * Verify the transaction PIN against the backend.
   *
   * Returns the backend's security signal rather than collapsing it to a boolean.
   * This used to be `catch { return false }`, which discarded `attemptsLeft` and
   * the `ACCOUNT_LOCKED` state — so the customer could not be told how many tries
   * remained, or that four wrong PINs had just paused their outgoing payments for
   * 24 hours. That is exactly what the web PIN modal shows.
   */
  const verifyPin = useCallback(async (pin: string): Promise<PinVerifyResult> => {
    try {
      await api.post('/api/pin/verify', { pin });
      return { valid: true };
    } catch (err) {
      if (err instanceof ApiError) {
        const data = (err.data ?? {}) as Record<string, unknown>;
        const code = typeof data.code === 'string' ? data.code : undefined;
        return {
          valid: false,
          code,
          message: typeof data.message === 'string' ? data.message : err.message,
          attemptsLeft: typeof data.attemptsLeft === 'number' ? data.attemptsLeft : undefined,
          locked: code === 'ACCOUNT_LOCKED',
          restrictedUntil:
            typeof data.transfersRestrictedUntil === 'string' ? data.transfersRestrictedUntil : undefined,
        };
      }
      return { valid: false, message: 'We could not check your PIN. Check your connection and try again.' };
    }
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        isLoading,
        sessionCheckFailed,
        retrySessionCheck,
        hydratedCacheAgeMs,
        biometricEnabled,
        login,
        signup,
        verifyOtp,
        verifyPhone,
        resendOtp,
        reactivate,
        logout,
        biometricUnlock,
        unlockWithPassword,
        enableBiometric,
        disableBiometric,
        biometricLogin,
        enableBiometricLogin,
        disableBiometricLogin,
        refreshUser,
        resetFinThread,
        verifyPin,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextType {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
