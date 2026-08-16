import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api, ApiError, apiFetch, clearSession, getOrCreateDeviceId } from '@/lib/api';
import {
  attemptBiometricUnlock,
  checkBiometricAvailability,
  type BiometricAvailability,
  type BiometricUnlockOutcome,
} from '@/lib/appLock';
import { PREFERENCE_KEYS, preferenceStore } from '@/lib/secureStorage';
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
  /** Backend returns 202 + { code: "REQUIRES_REACTIVATION", userId, maskedEmail } */
  | { type: 'device_conflict'; userId: string; maskedEmail?: string };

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
  biometricEnabled: boolean;
  login: (email: string, password: string) => Promise<LoginResult>;
  signup: (data: SignupData) => Promise<void>;
  /** Backend: POST /api/auth/verify-otp with { email, code } */
  verifyOtp: (email: string, code: string) => Promise<void>;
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
  refreshUser: () => Promise<void>;
  verifyPin: (pin: string) => Promise<PinVerifyResult>;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [biometricEnabled, setBiometricEnabled] = useState(false);

  useEffect(() => {
    void initAuth();
  }, []);

  const initAuth = async () => {
    try {
      const [me, bioPref] = await Promise.all([
        api.get<User>('/api/auth/me'),
        preferenceStore.get(PREFERENCE_KEYS.biometricPreferred),
      ]);
      setUser(me);
      setBiometricEnabled(bioPref === 'true');
    } catch {
      await clearSession();
    } finally {
      setIsLoading(false);
    }
  };

  const refreshUser = useCallback(async () => {
    try {
      const me = await api.get<User>('/api/auth/me');
      setUser(me);
    } catch {}
  }, []);

  const login = useCallback(async (email: string, password: string): Promise<LoginResult> => {
    const deviceId = await getOrCreateDeviceId();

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
      };
    }

    if (body?.user) setUser(body.user as User);
    else await refreshUser();
    return { type: 'success' };
  }, [refreshUser]);

  const signup = useCallback(async (data: SignupData) => {
    const deviceId = await getOrCreateDeviceId();
    await api.post('/api/auth/signup', { ...data, deviceId });
  }, []);

  /**
   * Backend: POST /api/auth/verify-otp
   * Body: { email, code }   ← field is "code", not "otp"
   */
  const verifyOtp = useCallback(async (email: string, code: string) => {
    const result = await api.post<Record<string, unknown>>('/api/auth/verify-otp', {
      email,
      code,
    });
    if (result?.user) setUser(result.user as User);
    else await refreshUser();
  }, [refreshUser]);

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
    const result = await api.post<Record<string, unknown>>('/api/auth/reactivate', {
      userId,
      otp,
      deviceId,
    });
    if (result?.user) setUser(result.user as User);
    else await refreshUser();
  }, [refreshUser]);

  const logout = useCallback(async () => {
    try {
      await api.post('/api/auth/logout');
    } catch {}
    await clearSession();
    setUser(null);
  }, []);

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
        biometricEnabled,
        login,
        signup,
        verifyOtp,
        reactivate,
        logout,
        biometricUnlock,
        unlockWithPassword,
        enableBiometric,
        disableBiometric,
        refreshUser,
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
