import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { api, ApiError, apiFetch, clearSession, getOrCreateDeviceId } from '@/lib/api';
import type { User } from '@/lib/types';

const BIOMETRIC_PREF_KEY = 'pulsepay_biometric_enabled';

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
  biometricUnlock: () => Promise<boolean>;
  enableBiometric: () => Promise<void>;
  disableBiometric: () => Promise<void>;
  refreshUser: () => Promise<void>;
  verifyPin: (pin: string) => Promise<boolean>;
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
        AsyncStorage.getItem(BIOMETRIC_PREF_KEY),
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

  const biometricUnlock = useCallback(async (): Promise<boolean> => {
    if (Platform.OS === 'web') return true;
    try {
      const LocalAuth = await import('expo-local-authentication');
      const hasHardware = await LocalAuth.hasHardwareAsync();
      const isEnrolled = await LocalAuth.isEnrolledAsync();
      if (!hasHardware || !isEnrolled) return true;
      const result = await LocalAuth.authenticateAsync({
        promptMessage: 'Unlock PulsePay',
        fallbackLabel: 'Use password',
        cancelLabel: 'Cancel',
      });
      return result.success;
    } catch {
      return true;
    }
  }, []);

  const enableBiometric = useCallback(async () => {
    await AsyncStorage.setItem(BIOMETRIC_PREF_KEY, 'true');
    setBiometricEnabled(true);
  }, []);

  const disableBiometric = useCallback(async () => {
    await AsyncStorage.setItem(BIOMETRIC_PREF_KEY, 'false');
    setBiometricEnabled(false);
  }, []);

  const verifyPin = useCallback(async (pin: string): Promise<boolean> => {
    try {
      await api.post('/api/pin/verify', { pin });
      return true;
    } catch {
      return false;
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
