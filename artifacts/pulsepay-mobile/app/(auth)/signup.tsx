import React, { useEffect, useState } from 'react';
import {
  KeyboardAvoidingView,
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Logo } from '@/components/Logo';
import { LaunchEmergence } from '@/components/LaunchEmergence';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { toUserMessage } from '@/lib/errors';

export default function SignupScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { signup } = useAuth();
  // `pulsepay://signup?ref=CODE` (or a universal link the OS routes to this
  // screen) — Expo Router surfaces the query string here. Every referral share
  // link (see lib/referralsLogic.ts's referralShareLink) points at
  // `/signup?ref=CODE`, exactly mirroring web's `?ref=` handling in
  // Signup.tsx — but this screen was never reading it, so a friend who
  // followed a link still had to know to type the code in by hand, and if
  // they didn't, neither side got paid.
  const { ref } = useLocalSearchParams<{ ref?: string }>();

  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [middleName, setMiddleName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [referralCode, setReferralCode] = useState('');
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Prefill from the link, same normalisation web applies — stays editable,
  // so the customer can still clear or change it.
  useEffect(() => {
    if (!ref) return;
    const normalised = ref.trim().toUpperCase().slice(0, 20);
    if (normalised) setReferralCode(normalised);
  }, [ref]);

  const handleSignup = async () => {
    if (!firstName.trim() || !lastName.trim() || !email.trim() || !phone.trim() || !password.trim()) {
      setError('Please fill in all required fields.');
      return;
    }
    // Mirrors normalizeNgPhone() on the server. Checked here so the customer is
    // told immediately rather than after a round trip.
    if (!/^(0[789]\d{9}|234[789]\d{9}|[789]\d{9})$/.test(phone.replace(/\D/g, ''))) {
      setError('Enter a valid Nigerian phone number.');
      return;
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    // The server requires both a letter and a digit, and rejects the signup with a
    // bare message and no code. Checking here means the customer is told which
    // rule they missed instead of just "invalid".
    if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) {
      setError('Password must include at least one letter and one number.');
      return;
    }
    if (confirmPassword !== password) {
      setError('Those passwords do not match.');
      return;
    }
    if (!termsAccepted) {
      setError('You must accept the Terms of Service and Privacy Policy to continue.');
      return;
    }
    setError('');
    setLoading(true);
    const normalisedEmail = email.trim().toLowerCase();
    try {
      const result = await signup({
        firstName: firstName.trim(),
        middleName: middleName.trim() || undefined,
        lastName: lastName.trim(),
        email: normalisedEmail,
        phone: phone.trim(),
        password,
        // Sent, not discarded. The web client stripped this before posting, so no
        // record of consent existed for any customer on either platform.
        termsAccepted,
        ...(referralCode.trim() ? { referralCode: referralCode.trim() } : {}),
      });

      /*
       * Carry the server's verification state to the OTP screen. Email is always
       * first — it is the only channel whose delivery failure aborts signup — and
       * the phone details are handed over so that when the email step completes,
       * the phone step already knows which number to name and, in a sandbox
       * without an SMS provider, which test code to display.
       */
      router.replace({
        pathname: '/(auth)/otp',
        params: {
          email: normalisedEmail,
          channel: 'email',
          masked: result.verification?.email?.masked ?? '',
        },
      });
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
          { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 32 },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="arrow-left" size={22} color={colors.foreground} />
        </TouchableOpacity>

        {/* Settles in as the launch reveal lifts — see components/LaunchEmergence.tsx. */}
        <LaunchEmergence style={styles.header}>
          <Logo size="sm" />
          <Text style={[styles.title, { color: colors.foreground }]}>Create account</Text>
          <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
            Join Nigeria's modern digital wallet
          </Text>
        </LaunchEmergence>

        <View style={styles.form}>
          <View style={styles.row}>
            <View style={styles.half}>
              <FormInput
                label="First name"
                placeholder=""
                value={firstName}
                onChangeText={setFirstName}
                autoCapitalize="words"
              />
            </View>
            <View style={styles.half}>
              <FormInput
                label="Last name"
                placeholder=""
                value={lastName}
                onChangeText={setLastName}
                autoCapitalize="words"
              />
            </View>
          </View>
          <FormInput
            label="Middle name (optional)"
            placeholder=""
            value={middleName}
            onChangeText={setMiddleName}
            autoCapitalize="words"
          />
          <FormInput
            label="Email address"
            placeholder=""
            value={email}
            onChangeText={setEmail}
            keyboardType="email-address"
            autoComplete="email"
            leftIcon={<Feather name="mail" size={16} color={colors.mutedForeground} />}
          />
          <FormInput
            label="Phone number"
            placeholder=""
            value={phone}
            onChangeText={setPhone}
            keyboardType="phone-pad"
            autoComplete="tel"
            leftIcon={<Feather name="phone" size={16} color={colors.mutedForeground} />}
          />
          <FormInput
            label="Password"
            placeholder="8+ characters, with a letter and a number"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            leftIcon={<Feather name="lock" size={16} color={colors.mutedForeground} />}
          />
          <FormInput
            label="Confirm password"
            placeholder="Re-enter your password"
            value={confirmPassword}
            onChangeText={setConfirmPassword}
            secureTextEntry
            leftIcon={<Feather name="lock" size={16} color={colors.mutedForeground} />}
          />
          <FormInput
            label="Referral code (optional)"
            placeholder="Who invited you?"
            value={referralCode}
            onChangeText={(t) => setReferralCode(t.toUpperCase())}
            autoCapitalize="characters"
            leftIcon={<Feather name="gift" size={16} color={colors.mutedForeground} />}
          />

          {/* Terms & Privacy checkbox */}
          <TouchableOpacity
            style={styles.termsRow}
            onPress={() => setTermsAccepted((v) => !v)}
            activeOpacity={0.7}
          >
            <View
              style={[
                styles.checkbox,
                {
                  borderColor: termsAccepted ? colors.primary : colors.border,
                  backgroundColor: termsAccepted ? colors.primary : 'transparent',
                },
              ]}
            >
              {termsAccepted && <Feather name="check" size={12} color="#fff" />}
            </View>
            <Text style={[styles.termsText, { color: colors.mutedForeground }]}>
              I agree to the{' '}
              <Text
                style={[styles.termsLink, { color: colors.primary }]}
                onPress={() => Linking.openURL('https://pulsepay.com.ng/terms')}
              >
                Terms of Service
              </Text>
              {' '}and{' '}
              <Text
                style={[styles.termsLink, { color: colors.primary }]}
                onPress={() => Linking.openURL('https://pulsepay.com.ng/privacy')}
              >
                Privacy Policy
              </Text>
            </Text>
          </TouchableOpacity>

          {error ? (
            <View style={[styles.errorBox, { backgroundColor: `${colors.destructive}15`, borderRadius: colors.radius }]}>
              <Feather name="alert-circle" size={14} color={colors.destructive} />
              <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text>
            </View>
          ) : null}

          <Button
            title="Create Account"
            onPress={handleSignup}
            loading={loading}
            size="lg"
            style={styles.btn}
          />
        </View>

        <View style={styles.footer}>
          <Text style={[styles.footerText, { color: colors.mutedForeground }]}>
            Already have an account?{' '}
          </Text>
          <TouchableOpacity onPress={() => router.push('/(auth)/login')}>
            <Text style={[styles.link, { color: colors.primary }]}>Sign in</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { paddingHorizontal: 24, gap: 24, flexGrow: 1 },
  back: { marginBottom: 4, alignSelf: 'flex-start', padding: 4 },
  header: { gap: 8 },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 28, letterSpacing: -0.5 },
  subtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 },
  form: { gap: 14 },
  row: { flexDirection: 'row', gap: 12 },
  half: { flex: 1 },
  termsRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginTop: 2 },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 4,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
    flexShrink: 0,
  },
  termsText: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    lineHeight: 20,
    flex: 1,
  },
  termsLink: { fontFamily: 'PlusJakartaSans_600SemiBold' },
  errorBox: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, flex: 1 },
  btn: { marginTop: 4 },
  footer: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center' },
  footerText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  link: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});
