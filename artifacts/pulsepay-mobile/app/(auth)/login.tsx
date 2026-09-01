import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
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

export default function LoginScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { login, resendOtp, biometricLogin, enableBiometricLogin } = useAuth();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  /*
   * Quick sign-in state.
   *
   * `quick` is checked WITHOUT reading the stored token, so mounting this screen
   * never raises a Face ID prompt on its own. An unprompted system dialog is how
   * customers learn to dismiss them without reading, and it would be actively wrong
   * here: somebody arriving at this screen may well intend to sign into a different
   * account.
   */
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

  /**
   * Ask once, after a password login, whether to enable quick sign-in.
   *
   * Resolves when the customer answers, so the caller can navigate afterwards.
   * Never rejects: this is an optional convenience and a failure to set it up must
   * not turn a successful sign-in into an error.
   */
  const offerQuickSignIn = useCallback(async (): Promise<void> => {
    // Already set up on this device, or the hardware cannot do it — nothing to ask.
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

    await new Promise<void>((resolve) => {
      Alert.alert(
        `Use ${label} next time?`,
        `Sign in with ${label} instead of typing your password. You can turn this off in Settings at any time.`,
        [
          { text: 'Not now', style: 'cancel', onPress: () => resolve() },
          {
            text: `Use ${label}`,
            onPress: async () => {
              try {
                const outcome = await enableBiometricLogin();
                if (!outcome.enrolled && outcome.reason === 'keystore_refused') {
                  /*
                   * The only failure worth interrupting for. It means the device has
                   * no secure lock screen, which the customer can fix — and we
                   * refused to store the token unprotected rather than silently
                   * leaving a readable password-equivalent behind.
                   */
                  Alert.alert(
                    'Could not set up quick sign-in',
                    'Your device would not store the sign-in key securely. Add a screen lock in your device settings, then enable it from PulsePay Settings.',
                  );
                }
              } catch {
                // Silent: they are signed in, which is what they came to do.
              } finally {
                resolve();
              }
            },
          },
        ],
        { cancelable: true, onDismiss: () => resolve() },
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
        /*
         * The server refused the token and it has been discarded. Stop offering the
         * button — leaving it would invite the customer to try a credential we
         * already know is dead.
         */
        setQuick({ available: false, reason: 'not_enrolled_here' });
        setError(result.message);
        return;
      }
      /*
       * `unavailable` covers a cancelled or failed OS prompt. Deliberately silent:
       * the customer dismissed a dialog they raised, and an error message for that
       * reads as a malfunction. The password form is already on screen.
       */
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
        /*
         * Offer quick sign-in, once, right after a password login.
         *
         * This is the only moment it can be offered honestly: enrolment mints a
         * password-equivalent credential, so the server requires a recently
         * authenticated session (`requireRecentActivity`) — and the customer has
         * just demonstrated they know the password, which is what makes it
         * legitimate to replace it with a biometric on this device.
         *
         * Asked rather than assumed. Provisioning a credential on someone's handset
         * without telling them is not a favour, and the answer is genuinely
         * personal: a shared phone is a good reason to decline.
         *
         * Deliberately does NOT block navigation. `offerQuickSignIn` resolves as
         * soon as the customer answers, and declining or any failure just proceeds.
         */
        await offerQuickSignIn();
        router.replace('/(tabs)');
      } else if (result.type === 'otp_required') {
        router.push({ pathname: '/(auth)/otp', params: { email: email.trim() } });
      } else if (result.type === 'device_conflict') {
        // Pass userId (from 202 body) and maskedEmail to the OTP-based reactivation screen
        router.push({
          pathname: '/(auth)/reactivate',
          params: {
            userId: result.userId,
            maskedEmail: result.maskedEmail ?? email.trim(),
            // Route params are strings, so this is read back as 'true'/'false'.
            cbnCeiling: result.cbnCeiling ? 'true' : 'false',
          },
        });
      } else if (result.type === 'email_unverified') {
        // The password was right; only the email confirmation is outstanding. Ask
        // for a fresh code rather than making them hunt for an old one.
        const normalised = email.trim().toLowerCase();
        try {
          await resendOtp(normalised, 'email');
        } catch {
          // Non-fatal: the screen has its own resend.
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
        {/*
          The receiving end of the launch reveal.

          `LaunchReveal` hands off by easing its lock-up down to exactly this size
          (`Logo size="md"`, 36px — see LAUNCH_MARK_HANDOFF_SIZE) while fading out, so
          this logo and that one read as the same object being set down. The rise below
          overlaps that fade, which is what makes the two feel like one settling motion
          rather than one layer being deleted to reveal another.
        */}
        <LaunchEmergence>
          <Logo size="md" />
        </LaunchEmergence>

        <LaunchEmergence delayMs={60} style={styles.header}>
          <Text style={[styles.title, { color: colors.foreground }]}>Welcome back</Text>
          <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
            Sign in to your PulsePay account
          </Text>
        </LaunchEmergence>

        {/*
          QUICK SIGN-IN — the primary action when this device is enrolled.

          Placed ABOVE the password form and given the filled treatment, because for
          an enrolled customer it is the thing they came here to press; burying it
          under the form would mean typing a password anyway. The password form stays
          fully visible underneath rather than behind a "use password instead"
          toggle: the biometric can fail for reasons nothing on this screen controls,
          and the fallback must never be a thing to go looking for.

          The address is shown masked. It confirms WHICH account is about to be
          signed into — necessary, because a shared or handed-on handset is exactly
          where signing into the wrong account matters — without printing a full
          email address on a screen somebody may be looking over.
        */}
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

          {/*
            Offered ONLY for a transport failure, and that condition is the point.
            
            "Network request failed" is React Native's message for any failure below HTTP,
            and it is the same string whether the phone has no signal, DNS failed, or the app
            is refusing the server's certificate. The last of those actually happened here
            and cost three build-and-reinstall cycles to identify, because from this screen
            it is indistinguishable from bad signal.
            
            A wrong password or a locked account produces a real message from the server, and
            a diagnostics link under those would just be noise — so it is not shown.
          */}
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
    fontFamily: 'Outfit_700Bold',
    fontSize: 28,
    letterSpacing: -0.5,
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
