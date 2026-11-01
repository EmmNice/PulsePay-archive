import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { router } from 'expo-router';
import { notifySessionExpired, onSessionExpired, resetSessionExpiryLatch } from '@/lib/sessionExpiry';
import {
  BACKGROUND_SESSION_RETRY_MS,
  readRememberedUser,
  REMEMBERED_LAUNCH_WAIT_MS,
  rememberUser,
  settlesWithin,
} from '@/lib/rememberedUser';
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
  forgetPreviousAccountTokens,
  getOrCreateDeviceId,
} from '@/lib/api';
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
  forgetBiometricLoginIfForAnotherAccount,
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
import { clearSigningSecret, storeSigningSecret } from '@/lib/requestSigning';
import { authCommitIsCurrent, authEpoch, beginAuthTransition, commitAuthPrincipal } from '@/lib/authEpoch';
import { clearTxnBiometric } from '@/lib/biometricPinAuth';
import { clearActiveCardIssuance } from '@/lib/cardIssuanceStorage';
import {
  clearQueryCacheForAuthChange,
  hydrateQueryCache,
  queryClient,
  saveQueryCache,
} from '@/lib/queryClient';
import { prefetchDashboard } from '@/lib/dashboardPrefetch';
import { VIRTUAL_ACCOUNT_KEY } from '@/hooks/useAccountNumber';
import type { User } from '@/lib/types';

let accountCredentialWrite = Promise.resolve();

function persistCredentialsForEpoch(
  epoch: number,
  userId: string,
  credentials: { signingSecret?: string; biometric?: { token: string; email: string } },
): Promise<void> {
  accountCredentialWrite = accountCredentialWrite.catch(() => {}).then(async () => {
    if (!authCommitIsCurrent(epoch, userId)) return;
    if (credentials.signingSecret) await storeSigningSecret(credentials.signingSecret);
    if (!authCommitIsCurrent(epoch, userId)) return;
    if (credentials.biometric) {
      await persistRotatedToken(credentials.biometric.token, credentials.biometric.email);
    }
  });
  return accountCredentialWrite;
}

export interface PinVerifyResult {
  valid: boolean;
  code?: string;
  message?: string;
  attemptsLeft?: number;
  locked?: boolean;
  restrictedUntil?: string;
}

export interface PasswordUnlockResult {
  unlocked: boolean;
  message?: string;
  attemptsRemaining?: number;
  blocked?: boolean;
  sessionExpired?: boolean;
}

export type LoginResult =
  | { type: 'success'; registrationPending?: boolean }
  | { type: 'otp_required' }
  | { type: 'device_conflict'; userId: string; maskedEmail?: string; cbnCeiling: boolean }
  | { type: 'email_unverified' }
  | { type: 'facial_required'; userId: string; maskedEmail?: string }
  /** Emergency Lock: a live face check on the login screen unlocks it (app/(auth)/unlock-face.tsx). */
  | { type: 'lock_face_required'; attemptsLeft: number; message: string }
  /** Emergency Lock with no face to check against, or after duress: PulsePay support unlocks it. */
  | { type: 'lock_support_required'; message: string }
  /** Support has opened an unlock: confirm the emailed code here, then staff finish it. */
  | { type: 'lock_support_verify'; maskedEmail?: string; message: string };

import {
  normaliseOnboardingStep,
  registrationStop,
  type OnboardingStep,
} from '@/lib/registrationGate';
export { normaliseOnboardingStep, type OnboardingStep };

export interface SignupResult {
  pendingVerification: boolean;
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
      undeliverable?: boolean;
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
  middleName?: string;
  lastName: string;
  email: string;
  phone: string;
  password: string;
  termsAccepted: boolean;
  referralCode?: string;
}

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  sessionCheckFailed: boolean;
  retrySessionCheck: () => Promise<void>;
  hydratedCacheAgeMs: number | null;
  biometricEnabled: boolean;
  login: (email: string, password: string) => Promise<LoginResult>;
  signup: (data: SignupData) => Promise<SignupResult>;
  verifyOtp: (email: string, code: string) => Promise<VerifyEmailResult>;
  verifyPhone: (email: string, code: string) => Promise<VerifyPhoneResult>;
  resendOtp: (email: string, channel: 'email' | 'phone') => Promise<ResendResult>;
  reactivate: (userId: string, otp: string) => Promise<void>;
  logout: () => Promise<void>;
  biometricUnlock: () => Promise<BiometricUnlockOutcome>;
  unlockWithPassword: (password: string) => Promise<PasswordUnlockResult>;
  enableBiometric: () => Promise<BiometricAvailability>;
  disableBiometric: () => Promise<void>;
  biometricLogin: () => Promise<BiometricLoginResult>;
  enableBiometricLogin: () => Promise<BiometricLoginEnrolResult>;
  disableBiometricLogin: () => Promise<void>;
  refreshUser: () => Promise<void>;
  resetFinThread: () => Promise<void>;
  verifyPin: (pin: string) => Promise<PinVerifyResult>;
}

export type BiometricLoginResult =
  | { type: 'success' }
  | { type: 'unavailable'; message?: string }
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
        | 'keystore_refused'
        | 'step_up_required'
        | 'refused';
      message?: string;
    };

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  /** Mirrors `user` so a refresh can tell whether the name changed without an impure updater. */
  const userRef = useRef<User | null>(null);
  useEffect(() => {
    userRef.current = user;
  }, [user]);
  const [isLoading, setIsLoading] = useState(true);
  const [sessionCheckFailed, setSessionCheckFailed] = useState(false);
  const [hydratedCacheAgeMs, setHydratedCacheAgeMs] = useState<number | null>(null);
  const [biometricEnabled, setBiometricEnabled] = useState(false);

  useEffect(() => {
    void initAuth();
  }, []);

  const resetFinThread = useCallback(async () => {
    await resetFinThreadIfFlagged({
      post: () => api.post('/api/ai/fin/conversation/new', {}),
      invalidate: () => queryClient.invalidateQueries({ queryKey: ['ai', 'fin', 'conversation'] }),
    });
  }, []);

  const resetFinThreadAfterAbsence = useCallback(async () => {
    const awaySince = await consumeFinAwaySince();
    if (!shouldStartFreshThreadAfterAbsence(awaySince)) return;
    await markFinNeedsFreshThread();
    await resetFinThread();
  }, [resetFinThread]);

  /*
   * Open the app from the profile remembered on this phone, for a launch on a network too slow to
   * answer the session check in time. The check itself carries on in the background.
   */
  const openFromRememberedUser = async (remembered: User, startedEpoch: number): Promise<boolean> => {
    if (!commitAuthPrincipal(startedEpoch, String(remembered.id))) return false;
    setUser(remembered);
    setSessionCheckFailed(false);
    const age = await hydrateQueryCache(remembered.id, startedEpoch);
    setHydratedCacheAgeMs(age);
    void prefetchDashboard(queryClient);
    return true;
  };

  /*
   * The session check after opening from the remembered profile. A fresh answer replaces the
   * remembered profile; a rejected session signs the customer out (the API client announces the
   * expiry); a network failure is retried with growing waits, because the customer is already in.
   */
  const confirmSessionInBackground = async (
    first: Promise<User>,
    startedEpoch: number,
    rememberedId: string,
  ): Promise<void> => {
    let pending: Promise<User> | null = first;
    for (let attempt = 0; ; attempt++) {
      try {
        const fresh = await (pending ?? api.get<User>('/api/auth/me'));
        if (!authCommitIsCurrent(startedEpoch)) return;
        if (String(fresh.id) !== rememberedId) {
          beginAuthTransition(String(fresh.id));
          await clearQueryCacheForAuthChange();
        } else if (!commitAuthPrincipal(startedEpoch, String(fresh.id))) {
          return;
        }
        setUser(fresh);
        void resetFinThreadAfterAbsence();
        void enrolBearerTokens().catch(() => {});
        return;
      } catch (failure) {
        if (shouldClearStoredSession(failure)) {
          notifySessionExpired();
          return;
        }
        const wait = BACKGROUND_SESSION_RETRY_MS[attempt];
        if (wait === undefined || !authCommitIsCurrent(startedEpoch)) return;
        pending = null;
        await new Promise((r) => setTimeout(r, wait));
        if (!authCommitIsCurrent(startedEpoch)) return;
      }
    }
  };

  const initAuth = async () => {
    const startedEpoch = authEpoch();
    const bioPref = await preferenceStore
      .get(PREFERENCE_KEYS.biometricPreferred)
      .catch(() => null);
    setBiometricEnabled(bioPref === 'true');
    const remembered = await readRememberedUser();

    try {
      const sessionCheck = api.get<User>('/api/auth/me', {
        timeoutMs: LAUNCH_SESSION_CHECK_TIMEOUT_MS,
      });
      // On a slow network, open from the remembered profile instead of making the customer wait.
      if (remembered && !(await settlesWithin(sessionCheck, REMEMBERED_LAUNCH_WAIT_MS))) {
        if (await openFromRememberedUser(remembered, startedEpoch)) {
          void confirmSessionInBackground(sessionCheck, startedEpoch, String(remembered.id));
          return;
        }
      }
      const me = await sessionCheck;
      if (!commitAuthPrincipal(startedEpoch, String(me.id))) return;
      setUser(me);
      setSessionCheckFailed(false);

      const age = await hydrateQueryCache(me.id, startedEpoch);
      setHydratedCacheAgeMs(age);
      void prefetchDashboard(queryClient);

      void resetFinThreadAfterAbsence();

      void enrolBearerTokens().catch(() => {});
    } catch (err) {
      if (shouldClearStoredSession(err)) {
        await clearSession();
        setSessionCheckFailed(false);
        await markFinNeedsFreshThread();
      } else if (remembered && (await openFromRememberedUser(remembered, startedEpoch))) {
        // The network failed outright, but this phone is still signed in: open, and keep checking.
        void confirmSessionInBackground(api.get<User>('/api/auth/me'), startedEpoch, String(remembered.id));
      } else {
        setSessionCheckFailed(true);
      }
    } finally {
      setIsLoading(false);
    }
  };

  // Every confirmed profile is remembered for the next slow launch; signing out removes it.
  useEffect(() => {
    if (user?.id != null) void rememberUser(user);
  }, [user]);

  const retrySessionCheck = useCallback(async () => {
    await initAuth();
  }, []);

  const refreshUser = useCallback(async () => {
    const startedEpoch = authEpoch();
    const expectedUserId = userRef.current?.id == null ? null : String(userRef.current.id);
    try {
      const me = await api.get<User>('/api/auth/me');
      if (!commitAuthPrincipal(startedEpoch, String(me.id))) return;
      if (expectedUserId && expectedUserId !== String(me.id)) {
        beginAuthTransition(String(me.id));
        await clearQueryCacheForAuthChange();
      }
      /*
       * A name change must also invalidate `/api/virtual-account`, which is cached and restored from
       * disk, or Add money keeps showing the old account name. Compared via a ref because a
       * `setUser` updater must be pure and React may run it more than once.
       */
      const before = userRef.current;
      const nameChanged =
        !!before &&
        (before.firstName !== me.firstName ||
          before.middleName !== me.middleName ||
          before.lastName !== me.lastName);

      setUser(me);
      if (nameChanged) {
        void queryClient.invalidateQueries({ queryKey: VIRTUAL_ACCOUNT_KEY });
      }
    } catch {}
  }, []);

  /*
   * Re-read the profile on foreground so server-side changes (such as an approved name change)
   * show without a relaunch. Must stay below `refreshUser`, which it lists as a dependency.
   */
  useEffect(() => {
    const userId = user?.id;
    if (!userId) return;
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'background' || next === 'inactive') {
        void saveQueryCache(userId);
        void markFinAwaySince();
      } else if (next === 'active') {
        void refreshUser();
        void resetFinThreadAfterAbsence();
      }
    });
    return () => sub.remove();
  }, [user?.id, refreshUser, resetFinThreadAfterAbsence]);

  /*
   * `signedInEmail` removes a quick sign-in left by a different account on this handset.
   * The biometric path omits it because it has just rotated that credential.
   */
  const settleAfterSignIn = useCallback((signedInEmail?: string | null) => {
    resetSessionExpiryLatch();

    if (signedInEmail) void forgetBiometricLoginIfForAnotherAccount(signedInEmail).catch(() => {});

    void resetFinThread();
  }, []);

  const login = useCallback(async (email: string, password: string): Promise<LoginResult> => {
    const deviceId = await getOrCreateDeviceId();

    /*
     * Clear the previous account's tokens before sending anything. The server trusts them over
     * the new cookie, so the customer would otherwise land in the account they left.
     */
    const signInEpoch = beginAuthTransition();
    await forgetPreviousAccountTokens();
    await clearQueryCacheForAuthChange();

    const response = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, deviceId }),
    });

    let body: Record<string, unknown> = {};
    try {
      body = await response.json();
    } catch {}

    if (response.status === 202 && body?.code === 'EMERGENCY_LOCK_SUPPORT_VERIFY') {
      return {
        type: 'lock_support_verify',
        maskedEmail: body.maskedEmail as string | undefined,
        message: String(body.message ?? ''),
      };
    }

    if (response.status === 202 && body?.code === 'EMERGENCY_LOCK_FACE_REQUIRED') {
      return {
        type: 'lock_face_required',
        attemptsLeft: typeof body.attemptsLeft === 'number' ? body.attemptsLeft : 3,
        message: String(body.message ?? ''),
      };
    }

    if (response.status === 202) {
      if (body?.code === 'REQUIRES_REACTIVATION') {
        return {
          type: 'device_conflict',
          userId: String(body.userId ?? ''),
          maskedEmail: body.maskedEmail as string | undefined,
          cbnCeiling: body.cbnCeiling === true,
        };
      }
    }

    if (!response.ok) {
      if (
        body?.requiresOtp ||
        body?.otpRequired ||
        body?.otpSent
      ) {
        return { type: 'otp_required' };
      }

      if (response.status === 403 && body?.code === 'EMAIL_NOT_VERIFIED') {
        return { type: 'email_unverified' };
      }
      if (response.status === 403 && body?.code === 'EMERGENCY_LOCK_SUPPORT_REQUIRED') {
        return { type: 'lock_support_required', message: String(body.message ?? '') };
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

    if (body?.requiresOtp || body?.otpRequired || body?.otpSent) {
      return { type: 'otp_required' };
    }
    if (body?.code === 'REQUIRES_REACTIVATION') {
      return {
        type: 'device_conflict',
        userId: String(body.userId ?? ''),
        maskedEmail: body.maskedEmail as string | undefined,
          cbnCeiling: body.cbnCeiling === true,
      };
    }

    const signingSecret = body?.requestSigningSecret as string | undefined;
    // The server sends the user flat (older builds wrapped it in `user`).
    const signedIn = (body?.user ?? (body?.id !== undefined ? body : null)) as User | null;
    if (signedIn) {
      if (!commitAuthPrincipal(signInEpoch, String(signedIn.id))) {
        throw new ApiError('A newer sign-in replaced this request.', 409);
      }
      setUser(signedIn);
      await persistCredentialsForEpoch(signInEpoch, String(signedIn.id), { signingSecret });
      if (authCommitIsCurrent(signInEpoch, String(signedIn.id))) {
        void enrolBearerTokens().catch(() => {});
      }
    } else {
      await refreshUser();
    }

    settleAfterSignIn(signedIn?.email ?? email);

    const stop = registrationStop(signedIn);
    return { type: 'success', registrationPending: stop !== null };
  }, [refreshUser, settleAfterSignIn]);

  const biometricLogin = useCallback(async (): Promise<BiometricLoginResult> => {
    const deviceId = await getOrCreateDeviceId();

    const token = await readBiometricToken();
    if (!token) return { type: 'unavailable' };

    const signInEpoch = beginAuthTransition();
    await forgetPreviousAccountTokens();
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
      if (shouldForgetBiometricCredentialForStatus(response.status)) {
        await clearBiometricToken().catch(() => {});
        return {
          type: 'password_required',
          message: (body?.message as string) || 'Please sign in with your password.',
        };
      }
      return {
        type: 'unavailable',
        message: (body?.message as string) || transientFailureMessage({ status: response.status }),
      };
    }

    const rotated = body?.biometricToken as string | undefined;
    const email = (body?.email as string | undefined) ?? '';
    const signingSecret = body?.requestSigningSecret as string | undefined;
    const nextUser = body as unknown as User;
    if (!commitAuthPrincipal(signInEpoch, String(nextUser.id))) {
      return { type: 'unavailable', message: 'A newer sign-in replaced this request.' };
    }
    setUser(nextUser);
    await persistCredentialsForEpoch(signInEpoch, String(nextUser.id), {
      signingSecret,
      biometric: rotated ? { token: rotated, email } : undefined,
    });
    if (!rotated && authCommitIsCurrent(signInEpoch, String(nextUser.id))) {
      await clearBiometricToken().catch(() => {});
    }
    if (authCommitIsCurrent(signInEpoch, String(nextUser.id))) {
      void enrolBearerTokens().catch(() => {});
    }
    settleAfterSignIn();
    return { type: 'success' };
  }, [settleAfterSignIn]);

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
        await api.post('/api/auth/biometric/revoke', {}).catch(() => {});
        return { enrolled: false, reason: 'keystore_refused' };
      }
      return { enrolled: true };
    } catch (err: any) {
      if (isStepUpRequired(err)) {
        return { enrolled: false, reason: 'step_up_required' };
      }
      return { enrolled: false, reason: 'refused', message: err?.message };
    }
  }, [user?.email]);

  const disableBiometricLogin = useCallback(async () => {
    await clearBiometricToken().catch(() => {});
    await api.post('/api/auth/biometric/revoke', {}).catch(() => {});
  }, []);

  const signup = useCallback(async (data: SignupData): Promise<SignupResult> => {
    const deviceId = await getOrCreateDeviceId();
    return api.post<SignupResult>('/api/auth/signup', { ...data, deviceId });
  }, []);

  const verifyOtp = useCallback(
    async (email: string, code: string): Promise<VerifyEmailResult> => {
      /* Verifying the email is the new account's first sign-in, so clear the previous account first. */
      const signInEpoch = beginAuthTransition();
      await forgetPreviousAccountTokens();
      await clearQueryCacheForAuthChange();
      const result = await api.post<Record<string, unknown>>('/api/auth/verify-otp', {
        email,
        code,
      });

      const nextUser = result as unknown as User;
      if (!commitAuthPrincipal(signInEpoch, String(nextUser.id))) {
        throw new ApiError('A newer sign-in replaced this verification.', 409);
      }
      setUser(nextUser);
      if (authCommitIsCurrent(signInEpoch, String(nextUser.id))) {
        void enrolBearerTokens().catch(() => {});
      }
      settleAfterSignIn(email);

      return {
        onboardingStep: normaliseOnboardingStep(result.onboardingStep),
        phoneVerificationRequired: result.phoneVerificationRequired === true,
      };
    },
    [settleAfterSignIn],
  );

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

  const reactivate = useCallback(async (userId: string, otp: string) => {
    const deviceId = await getOrCreateDeviceId();
    const signInEpoch = beginAuthTransition();
    await forgetPreviousAccountTokens();
    await clearQueryCacheForAuthChange();
    const result = await api.post<Record<string, unknown>>('/api/auth/reactivate', {
      userId,
      otp,
      deviceId,
    });
    const signingSecret = result?.requestSigningSecret as string | undefined;
    if (result?.user) {
      const nextUser = result.user as User;
      if (!commitAuthPrincipal(signInEpoch, String(nextUser.id))) return;
      setUser(nextUser);
      await persistCredentialsForEpoch(signInEpoch, String(nextUser.id), { signingSecret });
      if (authCommitIsCurrent(signInEpoch, String(nextUser.id))) {
        void enrolBearerTokens().catch(() => {});
      }
    } else await refreshUser();

    settleAfterSignIn((result?.user as User | undefined)?.email);
  }, [refreshUser, settleAfterSignIn]);

  const logout = useCallback(async () => {
    beginAuthTransition(null);
    setUser(null);
    await clearQueryCacheForAuthChange();
    await clearSigningSecret().catch(() => {});
    await clearTxnBiometric().catch(() => {});
    await clearActiveCardIssuance().catch(() => {});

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
  }, []);

  useEffect(() => {
    return onSessionExpired(() => {
      void (async () => {
        try {
          await logout();
          await markFinNeedsFreshThread();
        } finally {
          router.replace('/(auth)/login');
        }
      })();
    });
  }, [logout]);

  const biometricUnlock = useCallback(async (): Promise<BiometricUnlockOutcome> => {
    return attemptBiometricUnlock();
  }, []);

  const unlockWithPassword = useCallback(async (password: string): Promise<PasswordUnlockResult> => {
    try {
      const res = await api.post<{ valid?: boolean }>('/api/auth/verify-password', { password });
      return res?.valid === true
        ? { unlocked: true }
        : { unlocked: false, message: 'That password is incorrect.' };
    } catch (err) {
      if (err instanceof ApiError) {
        const data = (err.data ?? {}) as Record<string, unknown>;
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

  const verifyPin = useCallback(async (pin: string): Promise<PinVerifyResult> => {
    try {
      const data = await api.post<{
        valid?: boolean;
        noPinSet?: boolean;
        locked?: boolean;
        lockedUntil?: string;
        attemptsLeft?: number;
        error?: string;
        message?: string;
      }>('/api/pin/verify', { pin });

      if (data.valid === true) return { valid: true };
      const code = data.noPinSet
        ? 'PIN_SETUP_REQUIRED'
        : data.locked
          ? 'ACCOUNT_LOCKED'
          : 'WRONG_PIN';
      return {
        valid: false,
        code,
        message:
          data.message ??
          data.error ??
          (data.noPinSet
            ? 'Create your transaction PIN to continue.'
            : data.locked
              ? 'Money-out transactions are temporarily paused.'
              : 'Incorrect transaction PIN.'),
        attemptsLeft: data.attemptsLeft,
        locked: data.locked === true,
        restrictedUntil: data.lockedUntil,
      };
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
