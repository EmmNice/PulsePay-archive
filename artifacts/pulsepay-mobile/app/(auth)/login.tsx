import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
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

  const [quick, setQuick] = useState<BiometricLoginAvailability | null>(null);
  const [quickBusy, setQuickBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void biometricLoginAvailability().then((result) => {
      if (!cancelled) setQuick(result);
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
     * PulsePay's own dialog, not the system alert. It explains and asks; if the customer agrees,
     * the phone's own biometric sheet then does the actual check — that part belongs to the
     * operating system and cannot (and must not) be imitated by the app.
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

  const handleLogin = async () => {
    if (!email.trim() || !password.trim()) {
      setError('Please fill in all fields.');
      return;
    }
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
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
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
          <Text style={[styles.title, { color: colors.foreground }]}>Welcome back</Text>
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
            onChangeText={setEmail}
            keyboardType="email-address"
            autoComplete="email"
            leftIcon={<Feather name="mail" size={16} color={colors.mutedForeground} />}
          />
          <FormInput
            label="Password"
            placeholder="••••••••"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            autoComplete="current-password"
            leftIcon={<Feather name="lock" size={16} color={colors.mutedForeground} />}
          />

          <TouchableOpacity
            onPress={() => router.push('/(auth)/forgot-password')}
            style={styles.forgotRow}
            hitSlop={8}
          >
            <Text style={[styles.link, { color: colors.primary }]}>Forgot password?</Text>
          </TouchableOpacity>

          {error ? (
            <View style={[styles.errorBox, { backgroundColor: `${colors.destructive}15`, borderRadius: colors.radius }]}>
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
            title="Sign In"
            onPress={handleLogin}
            loading={loading}
            size="lg"
            style={styles.btn}
          />
        </View>

        <View style={styles.footer}>
          <Text style={[styles.footerText, { color: colors.mutedForeground }]}>
            Don't have an account?{' '}
          </Text>
          <TouchableOpacity onPress={() => router.push('/(auth)/signup')}>
            <Text style={[styles.link, { color: colors.primary }]}>Sign up</Text>
          </TouchableOpacity>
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
});
