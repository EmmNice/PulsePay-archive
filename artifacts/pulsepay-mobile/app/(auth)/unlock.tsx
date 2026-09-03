/**
 * App-lock screen.
 *
 * ## Two defects this replaces
 *
 * 1. It treated the result of `biometricUnlock()` as a boolean. That function now
 *    returns an outcome object, and `if (ok)` on an object is ALWAYS true — so the
 *    lock would have opened unconditionally. It was already effectively open
 *    before, because the old `biometricUnlock` returned `true` for "no hardware",
 *    "web", and any thrown error.
 *
 * 2. "Use password instead" called `logout()` and sent the customer to the login
 *    screen. That is not a password fallback, it is a sign-out — it destroys the
 *    session the lock exists to protect and makes the customer re-authenticate
 *    from scratch, which is why nobody would use it. The fallback now verifies the
 *    password against the SERVER and unlocks the existing session.
 *
 * The password path is not a convenience. On a handset with no enrolled
 * biometric, it is the ONLY way in, and `lib/appLock` deliberately reports
 * biometric unavailability rather than silently unlocking.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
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
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { checkBiometricAvailability, clearBackgroundedAt, type BiometricAvailability } from '@/lib/appLock';
import { Logo } from '@/components/Logo';
import { LaunchEmergence } from '@/components/LaunchEmergence';
import { Button } from '@/components/Button';

export default function UnlockScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { biometricUnlock, unlockWithPassword, logout, user, biometricEnabled } = useAuth();

  const [availability, setAvailability] = useState<BiometricAvailability | null>(null);
  const [status, setStatus] = useState<string>('');
  const [password, setPassword] = useState('');
  const [showPasswordField, setShowPasswordField] = useState(false);
  const [busy, setBusy] = useState(false);

  const unlock = useCallback(async () => {
    // Clear the backgrounded marker so the gate does not immediately re-lock.
    await clearBackgroundedAt();
    router.replace('/(tabs)');
  }, []);

  const tryBiometric = useCallback(async () => {
    setStatus('');
    setBusy(true);
    try {
      const outcome = await biometricUnlock();
      if (outcome.unlocked) {
        await unlock();
        return;
      }
      // Every non-success lands here, and every one of them offers the password.
      setShowPasswordField(true);
      setStatus(
        outcome.reason === 'unavailable'
          ? 'Biometrics are not available on this device. Enter your password to continue.'
          : outcome.reason === 'lockout'
            ? 'Too many biometric attempts. Enter your password to continue.'
            : outcome.reason === 'cancelled'
              ? 'Enter your password to continue.'
              : 'We could not verify your biometrics. Enter your password to continue.',
      );
    } finally {
      setBusy(false);
    }
  }, [biometricUnlock, unlock]);

  useEffect(() => {
    void (async () => {
      const avail = await checkBiometricAvailability();
      setAvailability(avail);
      // Only auto-prompt when biometrics can actually succeed AND the customer
      // asked for them. Otherwise go straight to the password field rather than
      // showing a button that cannot work.
      if (avail.available && biometricEnabled) {
        void tryBiometric();
      } else {
        setShowPasswordField(true);
        if (!avail.available) {
          setStatus('Enter your password to unlock.');
        }
      }
    })();
    // Intentionally runs once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submitPassword = useCallback(async () => {
    if (!password || busy) return;
    setStatus('');
    setBusy(true);
    try {
      const result = await unlockWithPassword(password);
      if (result.unlocked) {
        setPassword('');
        await unlock();
        return;
      }
      if (result.sessionExpired) {
        // The session died while locked. Signing out is correct here — there is no
        // session left to unlock.
        await logout();
        router.replace('/(auth)/login');
        return;
      }
      setStatus(
        result.attemptsRemaining !== undefined
          ? `${result.message} ${result.attemptsRemaining} attempt${result.attemptsRemaining === 1 ? '' : 's'} remaining.`
          : (result.message ?? 'That password is incorrect.'),
      );
    } finally {
      setBusy(false);
    }
  }, [password, busy, unlockWithPassword, unlock, logout]);

  const signOut = useCallback(async () => {
    await logout();
    router.replace('/(auth)/login');
  }, [logout]);

  const canUseBiometric = availability?.available === true;
  const biometricWord =
    availability?.available && availability.kind === 'face'
      ? 'Face ID'
      : availability?.available && availability.kind === 'fingerprint'
        ? 'fingerprint'
        : 'biometrics';
  const biometricLabel = `Unlock with ${biometricWord}`;

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.background }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        contentContainerStyle={[
          styles.container,
          { paddingTop: insets.top + 48, paddingBottom: insets.bottom + 32 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        {/*
          The signed-in launch destination, so it receives the reveal too — see
          components/LaunchEmergence.tsx. A returning customer with biometrics enabled
          lands here rather than on login, and this is the screen the reveal dissolves
          into for them.
        */}
        <LaunchEmergence>
          <Logo size="lg" />
        </LaunchEmergence>

        <View style={styles.body}>
          <View style={[styles.iconWrap, { backgroundColor: `${colors.primary}18` }]}>
            <Feather name="lock" size={36} color={colors.primary} />
          </View>

          <Text
            style={[styles.title, { color: colors.foreground }]}
            // Respect the OS text size, but stop a huge setting from pushing the
            // password field off screen.
            maxFontSizeMultiplier={1.6}
          >
            Welcome back{user?.firstName ? `, ${user.firstName}` : ''}
          </Text>
          <Text
            style={[styles.subtitle, { color: colors.mutedForeground }]}
            maxFontSizeMultiplier={1.8}
          >
            Your session is locked for your security
          </Text>

          {status ? (
            <Text
              style={[styles.status, { color: colors.mutedForeground }]}
              accessibilityLiveRegion="polite"
              maxFontSizeMultiplier={1.8}
            >
              {status}
            </Text>
          ) : null}

          {/*
            Biometric first, and ALONE.

            The big biometric target is the whole screen until — and only until — a
            biometric attempt fails or is cancelled. The password field is not shown
            beside it: asking for a password next to a fingerprint prompt reads as "do
            both", which is not what happens (a biometric success unlocks on its own).
            So while biometrics are still the active method, this is all there is.
          */}
          {canUseBiometric && !showPasswordField ? (
            <TouchableOpacity
              style={[styles.biometricBtn, { backgroundColor: `${colors.primary}18` }]}
              onPress={tryBiometric}
              disabled={busy}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel={biometricLabel}
            >
              {busy ? (
                <ActivityIndicator color={colors.primary} />
              ) : (
                <Feather
                  name={availability?.available && availability.kind === 'face' ? 'smile' : 'unlock'}
                  size={40}
                  color={colors.primary}
                />
              )}
            </TouchableOpacity>
          ) : null}

          {showPasswordField ? (
            /*
              Only reached once biometrics have failed, been cancelled, or are
              unavailable. Now the password IS the next action — the big biometric
              button is gone, and biometrics are demoted to a small "try again" link
              below, so a spurious sensor failure is still recoverable without being
              the thing competing for the tap.
            */
            <View style={styles.passwordBlock}>
              <TextInput
                style={[
                  styles.input,
                  { borderColor: colors.border, color: colors.foreground, backgroundColor: colors.card },
                ]}
                placeholder="Your password"
                placeholderTextColor={colors.mutedForeground}
                secureTextEntry
                autoCapitalize="none"
                autoComplete="password"
                textContentType="password"
                value={password}
                onChangeText={setPassword}
                onSubmitEditing={submitPassword}
                returnKeyType="go"
                editable={!busy}
                accessibilityLabel="Password"
              />
              <Button
                title={busy ? 'Unlocking…' : 'Unlock'}
                onPress={submitPassword}
                disabled={!password || busy}
              />
              {canUseBiometric ? (
                <TouchableOpacity
                  onPress={tryBiometric}
                  disabled={busy}
                  accessibilityRole="button"
                  style={styles.bioAgain}
                >
                  <Feather name="unlock" size={14} color={colors.mutedForeground} />
                  <Text style={[styles.bioAgainText, { color: colors.mutedForeground }]}>
                    Try {biometricWord} again
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ) : canUseBiometric ? (
            <TouchableOpacity onPress={() => setShowPasswordField(true)} accessibilityRole="button">
              <Text style={[styles.link, { color: colors.mutedForeground }]}>Use password instead</Text>
            </TouchableOpacity>
          ) : null}
        </View>

        <Button title="Sign out" variant="ghost" onPress={signOut} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flexGrow: 1, alignItems: 'center', paddingHorizontal: 24, gap: 28 },
  body: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14, width: '100%' },
  iconWrap: {
    width: 84,
    height: 84,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 24, letterSpacing: -0.5, textAlign: 'center' },
  subtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
  status: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, textAlign: 'center', paddingHorizontal: 8 },
  biometricBtn: {
    width: 88,
    height: 88,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 8,
  },
  passwordBlock: { width: '100%', gap: 12, marginTop: 8 },
  input: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 16,
    // Generous minimum so a large system font size does not clip the text, and so
    // the target comfortably exceeds the 44pt minimum.
    minHeight: 52,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 16,
  },
  link: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, paddingVertical: 12 },
  bioAgain: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 12 },
  bioAgainText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
});
