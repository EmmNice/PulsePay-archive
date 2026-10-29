import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  type AppStateStatus,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather, MaterialCommunityIcons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { TopLoadingBar } from '@/components/TopLoadingBar';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/Button';
import { Avatar } from '@/components/Avatar';
import { PinKeypad } from '@/components/PinKeypad';
import { APP_PASSCODE_LENGTH, checkAppPasscode, hasAppPasscode, resetPasscodeFailures } from '@/lib/appPasscode';
import { appAlert } from '@/lib/appDialog';
import { initials } from '@/lib/profileLogic';
import {
  checkBiometricAvailability,
  clearBackgroundedAt,
  markBackgrounded,
  readBackgroundedAt,
  readLockMode,
  shouldLockAfterBackground,
  subscribeLockMode,
} from '@/lib/appLock';
import {
  IDLE_CHECK_INTERVAL_MS,
  TRANSIENT_INACTIVE_GRACE_MS,
  idleLockDelayFor,
  shouldLockAfterIdle,
  type LockMode,
} from '@/lib/lockPolicy';
import { isLockSuppressed } from '@/lib/lockSuppression';
import { markFinNeedsFreshThread } from '@/lib/finThreadReset';

export function AppLockGate({ children }: { children: React.ReactNode }) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const {
    user,
    isLoading,
    sessionCheckFailed,
    biometricEnabled,
    biometricUnlock,
    unlockWithPassword,
    logout,
    resetFinThread,
    disableBiometric,
  } = useAuth();
  /*
   * Whether this phone has an app passcode. `null` means not read yet: the lock waits for the
   * answer, because deciding with a stale `false` is what showed the password to passcode users.
   * Passcode on: the keypad is the only way in. Off: biometrics (if on), then the password.
   */
  const [hasPin, setHasPasscode] = useState<boolean | null>(null);
  const [pin, setPin] = useState('');

  const [locked, setLocked] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void hasAppPasscode(user?.id != null ? String(user.id) : null).then((has) => {
      if (!cancelled) setHasPasscode(has);
    });
    return () => {
      cancelled = true;
    };
  }, [user?.id, locked]);
  const passcodeOnly = hasPin === true;
  // A phone that already had both on (set before this rule existed) keeps only the passcode.
  useEffect(() => {
    if (passcodeOnly && biometricEnabled) void disableBiometric();
  }, [passcodeOnly, biometricEnabled, disableBiometric]);
  const [checking, setChecking] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showPasswordEntry, setShowPasswordEntry] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [biometricAttempted, setBiometricAttempted] = useState(false);

  const appState = useRef<AppStateStatus>(AppState.currentState);
  const signedIn = !!user;

  const inactiveFuse = useRef<ReturnType<typeof setTimeout> | null>(null);
  const departed = useRef(false);
  const markedFreshThread = useRef(false);
  const lastActivity = useRef<number>(Date.now());
  const [lockMode, setLockMode] = useState<LockMode | null>(null);
  const [biometricAvailable, setBiometricAvailable] = useState(false);

  const clearFuse = useCallback(() => {
    if (inactiveFuse.current) {
      clearTimeout(inactiveFuse.current);
      inactiveFuse.current = null;
    }
  }, []);

  const engageLock = useCallback(() => {
    setLocked((wasLocked) => {
      if (!wasLocked) {
        setBiometricAttempted(false);
        setShowPasswordEntry(false);
        setError(null);
        // Re-read on every lock: the passcode may have been set or removed since the last one.
        setHasPasscode(null);
      }
      return true;
    });

    if (!markedFreshThread.current) {
      markedFreshThread.current = true;
      void markFinNeedsFreshThread();
    }
  }, []);

  const evaluateLock = useCallback(async () => {
    if (!signedIn) return;
    if (isLockSuppressed()) return;
    setChecking(true);
    try {
      const [mode, backgroundedAt] = await Promise.all([readLockMode(), readBackgroundedAt()]);
      setLockMode(mode);
      if (shouldLockAfterBackground({ mode, backgroundedAt, now: Date.now() })) {
        engageLock();
        return;
      }
      await clearBackgroundedAt();
      lastActivity.current = Date.now();
    } finally {
      setChecking(false);
    }
  }, [signedIn, engageLock]);

  /*
   * Whether this run of the app has seen the customer signed out. If it has, the next sign-in was
   * just made with a password or biometrics, which IS the unlock, so the lock must not fire on top
   * of it. A session restored at launch (never signed out in this run) is still checked.
   */
  const sawSignedOut = useRef(false);
  useEffect(() => {
    if (isLoading) return;
    if (!signedIn) {
      // A session check that could not reach the server is NOT a sign-out: the session is still
      // stored, and when the connection comes back the customer is restored without typing a
      // password. Counting it as one skipped the passcode after every slow launch.
      if (!sessionCheckFailed) sawSignedOut.current = true;
      setLocked(false);
      return;
    }
    if (sawSignedOut.current) {
      sawSignedOut.current = false;
      lastActivity.current = Date.now();
      departed.current = false;
      void clearBackgroundedAt();
      // Signing in with the password proves who this is, so a passcode locked by misses works again.
      void resetPasscodeFailures();
      return;
    }
    void evaluateLock();
  }, [isLoading, signedIn, sessionCheckFailed, evaluateLock]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      const prev = appState.current;
      appState.current = next;
      if (!signedIn) return;

      // The camera or photo picker is open on purpose: that is not the customer leaving.
      if (isLockSuppressed() && next !== 'active') return;

      if (next === 'background') {
        clearFuse();
        departed.current = true;
        void markBackgrounded();
        return;
      }

      if (next === 'inactive') {
        if (inactiveFuse.current) return;
        inactiveFuse.current = setTimeout(() => {
          inactiveFuse.current = null;
          if (appState.current !== 'active') {
            departed.current = true;
            void markBackgrounded();
          }
        }, TRANSIENT_INACTIVE_GRACE_MS);
        return;
      }

      if (next === 'active') {
        clearFuse();
        if (departed.current) {
          departed.current = false;
          void evaluateLock();
        } else if (prev !== 'active') {
          lastActivity.current = Date.now();
        }
      }
    });
    return () => {
      clearFuse();
      sub.remove();
    };
  }, [signedIn, evaluateLock, clearFuse]);

  useEffect(() => {
    if (!signedIn) return;
    let cancelled = false;
    void readLockMode().then((mode) => {
      if (!cancelled) setLockMode(mode);
    });
    const unsubscribe = subscribeLockMode((mode) => {
      if (!cancelled) setLockMode(mode);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [signedIn]);

  useEffect(() => {
    let cancelled = false;
    void checkBiometricAvailability().then((a) => {
      if (!cancelled) setBiometricAvailable(a.available);
    });
    return () => {
      cancelled = true;
    };
  }, [signedIn, locked]);

  useEffect(() => {
    if (!signedIn || locked || !lockMode) return;
    if (idleLockDelayFor(lockMode) === null) return;

    const tick = setInterval(() => {
      if (isLockSuppressed()) return;
      if (appState.current !== 'active') return;
      if (shouldLockAfterIdle({ mode: lockMode, lastActivityAt: lastActivity.current, now: Date.now() })) {
        void markBackgrounded();
        engageLock();
      }
    }, IDLE_CHECK_INTERVAL_MS);
    return () => clearInterval(tick);
  }, [signedIn, locked, lockMode, engageLock]);

  const noteActivity = useCallback(() => {
    lastActivity.current = Date.now();
  }, []);

  const finishUnlock = useCallback(async () => {
    await clearBackgroundedAt();
    void resetFinThread();
    lastActivity.current = Date.now();
    departed.current = false;
    markedFreshThread.current = false;
    setLocked(false);
    setPassword('');
    setPin('');
    setError(null);
    setShowPasswordEntry(false);
  }, [resetFinThread]);

  const tryBiometric = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const outcome = await biometricUnlock();
      if (outcome.unlocked) {
        await finishUnlock();
        return;
      }
      setShowPasswordEntry(true);
      const fallback = 'Enter your password.';
      if (outcome.reason === 'unavailable') {
        setError(`Biometrics are not available on this device. ${fallback}`);
      } else if (outcome.reason === 'lockout') {
        setError(`Too many biometric attempts. ${fallback}`);
      } else if (outcome.reason !== 'cancelled') {
        setError(`We could not verify you. ${fallback}`);
      }
    } finally {
      setBusy(false);
    }
  }, [biometricUnlock, finishUnlock, hasPin]);

  // Checked on this phone against the stored hash. There is no other way in; five misses sign out.
  const submitPin = useCallback(async (entered: string) => {
    if (!user?.id) return;
    setBusy(true);
    setError(null);
    try {
      const result = await checkAppPasscode(String(user.id), entered);
      if (result.ok) {
        await finishUnlock();
        return;
      }
      setPin('');
      if (result.disabled) {
        await clearBackgroundedAt();
        setLocked(false);
        await logout();
        router.replace('/(auth)/login');
        appAlert('Signed out', 'Too many wrong passcodes. Sign in with your password to continue.');
        return;
      }
      setError(`Incorrect passcode. ${result.attemptsLeft} attempt${result.attemptsLeft === 1 ? '' : 's'} left.`);
    } finally {
      setBusy(false);
    }
  }, [user?.id, finishUnlock, logout]);

  useEffect(() => {
    if (!locked || biometricAttempted || busy) return;
    if (hasPin === null) return; // still reading whether a passcode is set
    if (hasPin) {
      // Passcode only: no biometric prompt and no password.
      setShowPasswordEntry(false);
      setBiometricAttempted(true);
      return;
    }
    if (!biometricEnabled || Platform.OS === 'web') {
      setShowPasswordEntry(true);
      setBiometricAttempted(true);
      return;
    }
    setBiometricAttempted(true);
    void tryBiometric();
  }, [locked, biometricAttempted, busy, biometricEnabled, tryBiometric, hasPin]);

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
        await resetPasscodeFailures();
        await finishUnlock();
        return;
      }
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

  const signOutFromLock = useCallback(async () => {
    await clearBackgroundedAt();
    router.replace('/(auth)/login');
    await logout();
    setLocked(false);
  }, [logout]);

  const firstName = user?.firstName || 'there';
  const displayName = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || firstName;
  const maskedEmail =
    typeof user?.email === 'string' ? user.email.replace(/(.{2}).+(@.+)/, '$1***$2') : null;

  return (
    <View style={styles.flex} onTouchStart={noteActivity}>
      {children}

      {locked && (
        <View
          style={[
            styles.overlay,
            { backgroundColor: colors.background, paddingTop: insets.top + 40, paddingBottom: insets.bottom + 24 },
          ]}
          accessibilityViewIsModal
        >
          <ScrollView style={styles.lockScroll} contentContainerStyle={[styles.lockBody, passcodeOnly && styles.lockBodyPasscode]} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            {}
            <Avatar url={user?.profileImageUrl} size={84} fallback={initials(user ?? {})} radius={42} />

            <Text style={[styles.lockTitle, passcodeOnly && styles.lockTitleKuda, { color: colors.foreground }]}>
              {passcodeOnly ? 'WELCOME BACK' : 'Welcome back'}
            </Text>
            <Text style={[styles.lockWelcome, { color: colors.foreground }]}>{displayName}</Text>

            {/* The passcode screen is just the name and the keypad, as Kuda shows it. */}
            {maskedEmail && !passcodeOnly ? (
              <TouchableOpacity
                style={[styles.emailChip, { backgroundColor: colors.muted }]}
                onPress={() => void logout()}
                accessibilityRole="button"
                accessibilityLabel={`Signed in as ${maskedEmail}. Sign out and use a different account.`}
              >
                <Text style={[styles.emailChipText, { color: colors.foreground }]}>{maskedEmail}</Text>
                <View style={[styles.emailChipDivider, { backgroundColor: colors.border }]} />
                <Feather name="edit-2" size={12.5} color={colors.mutedForeground} />
              </TouchableOpacity>
            ) : null}

            {passcodeOnly ? (
              <View style={styles.passcode} testID="lock-passcode">
                <View style={styles.passcodeLabel}>
                  <MaterialCommunityIcons name="lock" size={16} color={colors.primary} />
                  <Text style={[styles.passcodeText, { color: colors.foreground }]}>Passcode</Text>
                </View>
                <PinKeypad
                  variant="lock"
                  leftAction={{ label: 'Sign Out', onPress: () => void signOutFromLock(), testID: 'lock-sign-out' }}
                  value={pin}
                  onChange={(next) => {
                    setPin(next);
                    setError(null);
                  }}
                  onComplete={(entered) => void submitPin(entered)}
                  disabled={busy}
                  testIDPrefix="lock-pin"
                  length={APP_PASSCODE_LENGTH}
                />
              </View>
            ) : null}

            {(hasPin === null || (busy && !showPasswordEntry)) && !passcodeOnly ? (
              <ActivityIndicator style={{ marginTop: 24 }} color={colors.primary} />
            ) : null}

            {error ? <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text> : null}

            {showPasswordEntry && !passcodeOnly && (
              <View style={styles.form}>
                <Text style={[styles.inputLabel, { color: colors.foreground }]}>Password</Text>
                <View style={styles.inputWrap}>
                  <TextInput
                    value={password}
                    onChangeText={(t) => {
                      setPassword(t);
                      setError(null);
                    }}
                    secureTextEntry={!showPassword}
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete="current-password"
                    placeholder="Enter your password"
                    placeholderTextColor={colors.mutedForeground}
                    style={[
                      styles.input,
                      { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground },
                    ]}
                    onSubmitEditing={() => void submitPassword()}
                    returnKeyType="go"
                  />
                  {}
                  <TouchableOpacity
                    style={styles.eyeBtn}
                    onPress={() => setShowPassword((v) => !v)}
                    accessibilityRole="button"
                    accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
                    hitSlop={10}
                  >
                    <Feather
                      name={showPassword ? 'eye-off' : 'eye'}
                      size={17}
                      color={colors.mutedForeground}
                    />
                  </TouchableOpacity>
                </View>

                {}
                <TouchableOpacity
                  style={styles.resetRow}
                  onPress={() => {
                    router.dismissAll?.();
                    router.replace('/(auth)/forgot-password');
                    void logout();
                  }}
                  accessibilityRole="button"
                >
                  <Text style={[styles.resetText, { color: colors.primary }]}>Reset password</Text>
                </TouchableOpacity>

                <Button
                  title="Unlock"
                  onPress={() => void submitPassword()}
                  loading={busy}
                  disabled={!password.trim()}
                />
              </View>
            )}

            {}
            {!passcodeOnly && hasPin !== null && biometricEnabled && biometricAvailable && Platform.OS !== 'web' && (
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

            {/* Biometrics fall back to the password. A passcode has no fallback. */}
            {!passcodeOnly && hasPin !== null && !showPasswordEntry && !busy && (
              <TouchableOpacity onPress={() => setShowPasswordEntry(true)} accessibilityRole="button">
                <Text style={[styles.bioRetryText, { color: colors.mutedForeground }]}>Use password instead</Text>
              </TouchableOpacity>
            )}
          </ScrollView>

          {/* With a passcode, Sign Out sits in the keypad's bottom-left key instead. */}
          {!passcodeOnly ? (
            <TouchableOpacity
              style={styles.signOutRow}
              onPress={() => void signOutFromLock()}
              accessibilityRole="button"
            >
              <Feather name="log-out" size={15} color={colors.mutedForeground} />
              <Text style={[styles.signOut, { color: colors.mutedForeground }]}>Sign out</Text>
            </TouchableOpacity>
          ) : null}

        </View>
      )}

      {}
      {checking && !locked && (
        <View style={[styles.overlay, styles.checking, { backgroundColor: colors.background }]}>
          <ActivityIndicator color={colors.primary} />
        </View>
      )}
      {/* Checking the passcode or password: the line across the top says it is working. */}
      <TopLoadingBar visible={locked && busy} testID="lock-loading-bar" />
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
  lockScroll: { flex: 1, width: '100%' },
  lockBody: { flexGrow: 1, justifyContent: 'center', alignItems: 'center', gap: 6, paddingBottom: 12 },
  lockWelcome: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  lockTitle: { fontFamily: 'PlusJakartaSans_800ExtraBold', fontSize: 26, marginTop: 16 },
  lockTitleKuda: { fontSize: 32, letterSpacing: 0.2, marginTop: 20 },
  passcode: { width: '100%', alignItems: 'center', gap: 6, marginTop: 40 },
  // Top-aligned with the passcode keypad, so a tall keypad never pushes the photo off the top.
  lockBodyPasscode: { justifyContent: 'flex-start', paddingTop: 8 },
  passcodeLabel: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  passcodeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  emailChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 14,
    paddingRight: 10,
    height: 32,
    borderRadius: 16,
    marginTop: 10,
  },
  emailChipText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  emailChipDivider: { width: 1, height: 14 },
  inputWrap: { position: 'relative', justifyContent: 'center' },
  eyeBtn: { position: 'absolute', right: 12, padding: 4 },
  resetRow: { alignSelf: 'flex-end' },
  resetText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  signOutRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 },
  securedFooter: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 20, opacity: 0.6 },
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
