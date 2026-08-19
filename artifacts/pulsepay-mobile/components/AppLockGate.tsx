import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  type AppStateStatus,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/Button';
import {
  clearBackgroundedAt,
  markBackgrounded,
  readBackgroundedAt,
  readLockMode,
  shouldLockAfterBackground,
} from '@/lib/appLock';

/**
 * The app lock.
 *
 * ## Why this file exists
 *
 * Everything needed for a privacy lock was already written and none of it was
 * ever called. `lib/appLock.ts` had `markBackgrounded`, `readBackgroundedAt` and
 * `attemptBiometricUnlock`; `lib/lockPolicy.ts` had the timing rules;
 * `AuthContext` exposed `biometricUnlock` and `unlockWithPassword`. But there
 * was no `AppState` listener and no lock screen anywhere in the app, so a
 * customer who switched "Biometric unlock" on in Settings had their preference
 * saved and then nothing whatsoever happened — the app never locked and never
 * prompted. That is exactly the reported "biometric lock is not working": the
 * toggle was fine, the gate did not exist.
 *
 * ## What it is, and what it is not
 *
 * A PRIVACY gate over an already-authenticated session — the same thing web's
 * `features/security/lockPolicy.ts` says of itself. It is not an authorisation
 * boundary: the session cookie stays valid while locked, and what actually
 * protects money is the server-side transaction-PIN gate. What this stops is
 * whoever picks up an unlocked handset from reading balances and history.
 *
 * ## Failing closed
 *
 * `shouldLockAfterBackground` returns true when there is no stored timestamp, so
 * a cold start locks. Unlocking requires either an affirmative OS biometric
 * success or a SERVER-verified password — `lib/appLock.ts` returns locked for
 * every other biometric outcome including thrown errors, and the password is
 * never checked on the device.
 *
 * Signed-out users are never gated: there is nothing private on screen, and
 * locking the login form would be a dead end.
 */
export function AppLockGate({ children }: { children: React.ReactNode }) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { user, isLoading, biometricEnabled, biometricUnlock, unlockWithPassword, logout } = useAuth();

  const [locked, setLocked] = useState(false);
  const [checking, setChecking] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showPasswordEntry, setShowPasswordEntry] = useState(false);
  const [biometricAttempted, setBiometricAttempted] = useState(false);

  const appState = useRef<AppStateStatus>(AppState.currentState);
  const signedIn = !!user;

  /** Ask the policy whether we should be locked right now. */
  const evaluateLock = useCallback(async () => {
    if (!signedIn) return;
    setChecking(true);
    try {
      const [mode, backgroundedAt] = await Promise.all([readLockMode(), readBackgroundedAt()]);
      if (shouldLockAfterBackground({ mode, backgroundedAt, now: Date.now() })) {
        /*
         * `setLocked(true)` is idempotent, but resetting the attempt flags is
         * NOT — and this function runs on every return to foreground, including
         * the ones caused by the biometric prompt itself. iOS reports 'inactive'
         * while a system dialog is up and 'active' when it closes, so resetting
         * `biometricAttempted` here unconditionally would re-arm the auto-prompt
         * effect the moment the prompt closed, and prompt again, forever.
         *
         * So the flags are only reset on a genuine unlocked → locked
         * transition, which is the only time a fresh prompt is wanted.
         */
        setLocked((wasLocked) => {
          if (!wasLocked) {
            setBiometricAttempted(false);
            setShowPasswordEntry(false);
            setError(null);
          }
          return true;
        });
      }
    } finally {
      setChecking(false);
    }
  }, [signedIn]);

  /*
   * Evaluate once auth has resolved. Waiting for `isLoading` matters: before it
   * resolves `user` is null, and treating that as "signed out" would skip the
   * lock on every cold start — the exact case the policy is most careful about.
   */
  useEffect(() => {
    if (isLoading) return;
    if (!signedIn) {
      setLocked(false);
      return;
    }
    void evaluateLock();
  }, [isLoading, signedIn, evaluateLock]);

  /*
   * The AppState listener. `inactive` is included alongside `background` because
   * iOS passes through it for the app switcher — which is precisely a moment
   * somebody else can see the screen.
   */
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      const prev = appState.current;
      appState.current = next;
      if (!signedIn) return;

      if (next === 'background' || next === 'inactive') {
        void markBackgrounded();
        return;
      }
      if (next === 'active' && (prev === 'background' || prev === 'inactive')) {
        void evaluateLock();
      }
    });
    return () => sub.remove();
  }, [signedIn, evaluateLock]);

  const finishUnlock = useCallback(async () => {
    await clearBackgroundedAt();
    setLocked(false);
    setPassword('');
    setError(null);
    setShowPasswordEntry(false);
  }, []);

  const tryBiometric = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const outcome = await biometricUnlock();
      if (outcome.unlocked) {
        await finishUnlock();
        return;
      }
      // Every non-success routes to the password, which is the only path that
      // works on hardware without biometrics.
      setShowPasswordEntry(true);
      if (outcome.reason === 'unavailable') {
        setError('Biometrics are not available on this device. Enter your password.');
      } else if (outcome.reason === 'lockout') {
        setError('Too many biometric attempts. Enter your password.');
      } else if (outcome.reason !== 'cancelled') {
        setError('We could not verify you. Enter your password.');
      }
    } finally {
      setBusy(false);
    }
  }, [biometricUnlock, finishUnlock]);

  /*
   * Offer the biometric prompt automatically, once, when the lock appears —
   * but only when the customer actually opted in. Prompting somebody who never
   * enabled it trains them to dismiss a dialog they did not ask for.
   */
  useEffect(() => {
    if (!locked || biometricAttempted || busy) return;
    if (!biometricEnabled || Platform.OS === 'web') {
      setShowPasswordEntry(true);
      setBiometricAttempted(true);
      return;
    }
    setBiometricAttempted(true);
    void tryBiometric();
  }, [locked, biometricAttempted, busy, biometricEnabled, tryBiometric]);

  const submitPassword = useCallback(async () => {
    if (!password.trim()) {
      setError('Enter your password.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await unlockWithPassword(password);
      if (result.unlocked) {
        await finishUnlock();
        return;
      }
      /*
       * The session died while locked. The customer cannot unlock their way out
       * of this — they have to sign in again — so we clear the lock and send
       * them to login rather than leaving them on a screen that can never
       * succeed.
       */
      if (result.sessionExpired) {
        await clearBackgroundedAt();
        setLocked(false);
        await logout();
        router.replace('/(auth)/login');
        return;
      }
      setError(
        result.attemptsRemaining !== undefined
          ? `${result.message ?? 'Incorrect password.'} ${result.attemptsRemaining} attempt${result.attemptsRemaining === 1 ? '' : 's'} left.`
          : (result.message ?? 'Incorrect password.'),
      );
    } finally {
      setBusy(false);
    }
  }, [password, unlockWithPassword, finishUnlock, logout]);

  return (
    <View style={styles.flex}>
      {children}

      {locked && (
        /*
          Rendered OVER the app rather than instead of it, so unlocking does not
          remount the whole tree and lose the customer's place. The overlay is
          opaque and covers everything, so nothing underneath is readable.
        */
        <View
          style={[
            styles.overlay,
            { backgroundColor: colors.background, paddingTop: insets.top + 40, paddingBottom: insets.bottom + 24 },
          ]}
          accessibilityViewIsModal
        >
          <View style={styles.lockBody}>
            <View style={[styles.lockIcon, { backgroundColor: `${colors.primary}18` }]}>
              <Feather name="lock" size={30} color={colors.primary} />
            </View>
            <Text style={[styles.lockTitle, { color: colors.foreground }]}>PulsePay is locked</Text>
            <Text style={[styles.lockSub, { color: colors.mutedForeground }]}>
              Unlock to see your balance and activity.
            </Text>

            {busy && !showPasswordEntry ? (
              <ActivityIndicator style={{ marginTop: 24 }} color={colors.primary} />
            ) : null}

            {error ? <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text> : null}

            {showPasswordEntry && (
              <View style={styles.form}>
                <Text style={[styles.inputLabel, { color: colors.mutedForeground }]}>Password</Text>
                <TextInput
                  value={password}
                  onChangeText={(t) => {
                    setPassword(t);
                    setError(null);
                  }}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder="Your account password"
                  placeholderTextColor={colors.mutedForeground}
                  style={[
                    styles.input,
                    { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground },
                  ]}
                  onSubmitEditing={() => void submitPassword()}
                  returnKeyType="go"
                />
                <Button title="Unlock" onPress={() => void submitPassword()} loading={busy} />
              </View>
            )}

            {/* Retry biometrics — available whenever the customer opted in, so a
                cancelled prompt is not a one-way trip to typing a password. */}
            {biometricEnabled && Platform.OS !== 'web' && (
              <TouchableOpacity
                style={styles.bioRetry}
                onPress={() => void tryBiometric()}
                disabled={busy}
                accessibilityRole="button"
              >
                <Feather name="unlock" size={15} color={colors.primary} />
                <Text style={[styles.bioRetryText, { color: colors.primary }]}>Use biometrics</Text>
              </TouchableOpacity>
            )}

            {!showPasswordEntry && !busy && (
              <TouchableOpacity onPress={() => setShowPasswordEntry(true)} accessibilityRole="button">
                <Text style={[styles.bioRetryText, { color: colors.mutedForeground }]}>Use password instead</Text>
              </TouchableOpacity>
            )}
          </View>

          <TouchableOpacity
            onPress={async () => {
              await clearBackgroundedAt();
              setLocked(false);
              await logout();
              router.replace('/(auth)/login');
            }}
            accessibilityRole="button"
          >
            <Text style={[styles.signOut, { color: colors.mutedForeground }]}>Sign out</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* A brief opaque cover while the policy is still being read, so a balance
          cannot flash on screen before the lock decides it should be hidden. */}
      {checking && !locked && (
        <View style={[styles.overlay, styles.checking, { backgroundColor: colors.background }]}>
          <ActivityIndicator color={colors.primary} />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    paddingHorizontal: 28,
    justifyContent: 'space-between',
    alignItems: 'center',
    zIndex: 1000,
  },
  checking: { justifyContent: 'center' },
  lockBody: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 10, width: '100%' },
  lockIcon: { width: 68, height: 68, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  lockTitle: { fontFamily: 'Outfit_700Bold', fontSize: 21, marginTop: 6 },
  lockSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center' },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, textAlign: 'center', marginTop: 10 },
  form: { width: '100%', gap: 10, marginTop: 18 },
  inputLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  input: {
    borderWidth: 1.5,
    borderRadius: 12,
    paddingHorizontal: 14,
    height: 48,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 15,
  },
  bioRetry: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 18 },
  bioRetryText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, marginTop: 10 },
  signOut: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
});
