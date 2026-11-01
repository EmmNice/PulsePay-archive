import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  type TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { TopLoadingBar } from '@/components/TopLoadingBar';
import { useAuth } from '@/context/AuthContext';
import { Logo } from '@/components/Logo';
import { LaunchEmergence } from '@/components/LaunchEmergence';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { toUserMessage } from '@/lib/errors';
import { holdLockedSignIn } from '@/lib/lockedSignIn';
import { isPlausibleEmail } from '@/lib/signupValidation';
import { checkBiometricAvailability } from '@/lib/appLock';
import {
  biometricLabel,
  biometricLoginAvailability,
  maskEmailForDisplay,
  type BiometricLoginAvailability,
} from '@/lib/biometricLogin';
import { appAlert } from '@/lib/appDialog';
import { withLockSuppressed } from '@/lib/lockSuppression';

export default function LoginScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { login, resendOtp, biometricLogin, enableBiometricLogin } = useAuth();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // A message handed back by the Emergency Lock face-check screen (unlock-face.tsx).
  const { notice } = useLocalSearchParams<{ notice?: string }>();
  useEffect(() => {
    if (typeof notice === 'string' && notice) setError(notice);
  }, [notice]);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({});
  const passwordRef = useRef<TextInput>(null);

  const [quick, setQuick] = useState<BiometricLoginAvailability | null>(null);
  const [quickBusy, setQuickBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void biometricLoginAvailability().then((result) => {
      if (cancelled) return;
      setQuick(result);
      // The account this phone signed in with last, so the customer only types the password.
      const remembered = result.available ? result.email : null;
      if (remembered) setEmail((current) => current || remembered);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const offerQuickSignIn = useCallback(async (): Promise<void> => {
    const availability = await biometricLoginAvailability();
    if (availability.available) return;
    if (
      availability.reason === 'unsupported_platform' ||
      availability.reason === 'no_hardware' ||
      availability.reason === 'not_enrolled' ||
      availability.reason === 'error'
    ) {
      return;
    }

    const hardware = await checkBiometricAvailability();
    if (!hardware.available) return;
    const label = biometricLabel(hardware.kind);

    /*
     * PulsePay's own dialog explains and asks. If the customer agrees, the operating system's
     * biometric sheet does the check; the app must not imitate it.
     */
    await new Promise<void>((resolve) => {
      appAlert(
        `Use ${label} next time?`,
        `Sign in with ${label} instead of typing your password. Your phone will ask you to confirm it's you. You can turn this off in Settings at any time.`,
        [
          {
            text: `Use ${label}`,
            onPress: async () => {
              try {
                const outcome = await withLockSuppressed(() => enableBiometricLogin());
                if (!outcome.enrolled && outcome.reason === 'keystore_refused') {
                  appAlert(
                    'Could not set up quick sign-in',
                    'Your device would not store the sign-in key securely. Add a screen lock in your device settings, then enable it from PulsePay Settings.',
                    undefined,
                    { tone: 'warning' },
                  );
                }
              } catch {
              } finally {
                resolve();
              }
            },
          },
          { text: 'Not now', style: 'cancel', onPress: () => resolve() },
        ],
        {
          cancelable: true,
          onDismiss: () => resolve(),
          icon: hardware.kind === 'face' ? 'smile' : 'unlock',
        },
      );
    });
  }, [enableBiometricLogin]);

  const handleBiometricLogin = useCallback(async () => {
    setError('');
    setQuickBusy(true);
    try {
      const result = await biometricLogin();
      if (result.type === 'success') {
        router.replace('/(tabs)');
        return;
      }
      if (result.type === 'password_required') {
        setQuick({ available: false, reason: 'not_enrolled_here' });
        setError(result.message);
        return;
      }
    } catch (err) {
      setError(toUserMessage(err, 'auth'));
    } finally {
      setQuickBusy(false);
    }
  }, [biometricLogin]);

  const checkFields = () => {
    const next: { email?: string; password?: string } = {};
    if (!email.trim()) next.email = 'Enter your email address.';
    else if (!isPlausibleEmail(email)) next.email = 'Enter a valid email address, like ada@example.com.';
    if (!password) next.password = 'Enter your password.';
    setFieldErrors(next);
    return !next.email && !next.password;
  };

  const handleLogin = async () => {
    if (loading) return;
    if (!checkFields()) return;
    setError('');
    setLoading(true);
    try {
      const result = await login(email.trim().toLowerCase(), password);
      if (result.type === 'success') {
        // Not while registration is unfinished: the next screen is a registration step, not the app.
        if (!result.registrationPending) await offerQuickSignIn();
        router.replace('/(tabs)');
      } else if (result.type === 'otp_required') {
        router.push({ pathname: '/(auth)/otp', params: { email: email.trim() } });
      } else if (result.type === 'device_conflict') {
        router.push({
          pathname: '/(auth)/reactivate',
          params: {
            userId: result.userId,
            maskedEmail: result.maskedEmail ?? email.trim(),
            cbnCeiling: result.cbnCeiling ? 'true' : 'false',
          },
        });
      } else if (result.type === 'email_unverified') {
        const normalised = email.trim().toLowerCase();
        try {
          await resendOtp(normalised, 'email');
        } catch {
        }
        router.push({
          pathname: '/(auth)/otp',
          params: { email: normalised, channel: 'email' },
        });
      } else if (result.type === 'lock_face_required') {
        // Kept in memory only, so the app can sign them in the moment the face check passes.
        holdLockedSignIn(email.trim().toLowerCase(), password);
        router.push({ pathname: '/(auth)/unlock-face', params: { attemptsLeft: String(result.attemptsLeft) } });
      } else if (result.type === 'lock_support_verify') {
        router.push({ pathname: '/(auth)/unlock-support', params: { maskedEmail: result.maskedEmail ?? '', message: result.message } });
      } else if (result.type === 'lock_support_required') {
        setError(result.message || 'Your account is locked. PulsePay support needs to confirm it\'s you before it can be unlocked.');
      } else if (result.type === 'facial_required') {
        router.push({
          pathname: '/(auth)/facial-unlock',
          params: { userId: result.userId, email: email.trim().toLowerCase() },
        });
      }
    } catch (err) {
      setError(toUserMessage(err, 'auth'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <ScrollView
        contentContainerStyle={[
          styles.container,
          { paddingTop: insets.top + 40, paddingBottom: insets.bottom + 32 },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {}
        <LaunchEmergence>
          <Logo size="md" />
        </LaunchEmergence>

        <LaunchEmergence delayMs={60} style={styles.header}>
          <Text style={[styles.title, { color: colors.foreground }]} accessibilityRole="header">
            Welcome back
          </Text>
          <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
            Sign in to your PulsePay account
          </Text>
        </LaunchEmergence>

        {}
        {quick?.available && (
          <View style={styles.quickWrap}>
            <TouchableOpacity
              onPress={() => void handleBiometricLogin()}
              disabled={quickBusy}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel={`Sign in with ${biometricLabel(quick.kind)}`}
              style={[
                styles.quickBtn,
                { backgroundColor: colors.primary, borderRadius: colors.radius, opacity: quickBusy ? 0.7 : 1 },
              ]}
            >
              {quickBusy ? (
                <ActivityIndicator color="#FFFFFF" />
              ) : (
                <>
                  <Feather
                    name={quick.kind === 'face' ? 'smile' : 'unlock'}
                    size={18}
                    color="#FFFFFF"
                  />
                  <Text style={styles.quickBtnText}>
                    Sign in with {biometricLabel(quick.kind)}
                  </Text>
                </>
              )}
            </TouchableOpacity>
            {quick.email ? (
              <Text style={[styles.quickHint, { color: colors.mutedForeground }]}>
                as {maskEmailForDisplay(quick.email)}
              </Text>
            ) : null}

            <View style={styles.divider}>
              <View style={[styles.dividerLine, { backgroundColor: colors.border }]} />
              <Text style={[styles.dividerText, { color: colors.mutedForeground }]}>
                or use your password
              </Text>
              <View style={[styles.dividerLine, { backgroundColor: colors.border }]} />
            </View>
          </View>
        )}

        <View style={styles.form}>
          <FormInput
            label="Email address"
            placeholder="you@example.com"
            value={email}
            onChangeText={(t) => {
              setEmail(t);
              if (fieldErrors.email) setFieldErrors((f) => ({ ...f, email: undefined }));
            }}
            error={fieldErrors.email}
            keyboardType="email-address"
            autoComplete="email"
            textContentType="username"
            autoCorrect={false}
            returnKeyType="next"
            onSubmitEditing={() => passwordRef.current?.focus()}
            submitBehavior="submit"
            leftIcon={<Feather name="mail" size={16} color={colors.mutedForeground} />}
            testID="input-login-email"
          />
          <FormInput
            ref={passwordRef}
            label="Password"
            placeholder="••••••••"
            value={password}
            onChangeText={(t) => {
              setPassword(t);
              if (fieldErrors.password) setFieldErrors((f) => ({ ...f, password: undefined }));
            }}
            error={fieldErrors.password}
            secureTextEntry
            autoComplete="current-password"
            textContentType="password"
            returnKeyType="go"
            onSubmitEditing={() => void handleLogin()}
            leftIcon={<Feather name="lock" size={16} color={colors.mutedForeground} />}
            testID="input-login-password"
          />

          <TouchableOpacity
            onPress={() => router.push('/(auth)/forgot-password')}
            style={styles.forgotRow}
            hitSlop={8}
            accessibilityRole="link"
          >
            <Text style={[styles.link, { color: colors.primary }]}>Forgot password?</Text>
          </TouchableOpacity>

          {error ? (
            <View
              style={[styles.errorBox, { backgroundColor: `${colors.destructive}15`, borderRadius: colors.radius }]}
              accessibilityLiveRegion="polite"
            >
              <Feather name="alert-circle" size={14} color={colors.destructive} />
              <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text>
            </View>
          ) : null}

          {}
          {error && /network request failed|could not reach|timed? out/i.test(error) ? (
            <TouchableOpacity
              onPress={() => router.push('/diagnostics')}
              style={styles.forgotRow}
              hitSlop={8}
              testID="button-login-diagnostics"
            >
              <Text style={[styles.link, { color: colors.primary }]}>Why can't it connect?</Text>
            </TouchableOpacity>
          ) : null}

          <Button
            title="Sign in"
            onPress={handleLogin}
            loading={loading}
            size="lg"
            style={styles.btn}
            testID="btn-login"
          />
        </View>

        <View style={styles.footer}>
          <Text style={[styles.footerText, { color: colors.mutedForeground }]}>
            Don't have an account?{' '}
          </Text>
          <TouchableOpacity onPress={() => router.push('/(auth)/signup')} accessibilityRole="link">
            <Text style={[styles.link, { color: colors.primary }]}>Sign up</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.trust}>
          <Feather name="shield" size={12} color={colors.mutedForeground} />
          <Text style={[styles.trustText, { color: colors.mutedForeground }]}>
            PulsePay will never ask for your password or PIN by phone, SMS or email.
          </Text>
        </View>
      </ScrollView>
      <TopLoadingBar visible={loading} />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: {
    paddingHorizontal: 24,
    gap: 32,
    flexGrow: 1,
  },
  header: { gap: 6 },
  title: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 28,
    letterSpacing: 0,
  },
  subtitle: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 15,
  },
  form: { gap: 16 },
  quickWrap: { gap: 10, marginTop: -12 },
  quickBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    height: 52,
  },
  quickBtnText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15.5, color: '#FFFFFF' },
  quickHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, textAlign: 'center' },
  divider: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 6 },
  dividerLine: { flex: 1, height: StyleSheet.hairlineWidth },
  dividerText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  forgotRow: { alignSelf: 'flex-end', marginTop: -4 },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 12,
  },
  errorText: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    flex: 1,
  },
  btn: { marginTop: 4 },
  footer: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 8,
  },
  footerText: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
  },
  link: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 14,
  },
  trust: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  trustText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, textAlign: 'center', flexShrink: 1 },
});
