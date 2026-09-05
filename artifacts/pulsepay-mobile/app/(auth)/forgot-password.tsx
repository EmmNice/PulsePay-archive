import React, { useState } from 'react';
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
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { api } from '@/lib/api';
import { isValidEmail } from '@/lib/authRecoveryLogic';

export default function ForgotPasswordScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [devLink, setDevLink] = useState<string | null>(null);

  const mutation = useMutation({
    // The endpoint always returns the same response (no account enumeration), so
    // success here means "we accepted your request", not "an account exists".
    mutationFn: () => api.post<{ dev_link?: string }>('/api/auth/forgot-password', { email: email.trim().toLowerCase() }),
    onSuccess: (data) => {
      setSent(true);
      if (data?.dev_link) setDevLink(data.dev_link);
    },
  });

  const canSubmit = isValidEmail(email) && !mutation.isPending;

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/*
        `insets.top` was used and `insets.bottom` was not, so the submit button at the end of
        this form ran flush into the Android navigation bar. Explicit flex on the container for
        the same reason as everywhere else — see lib/__tests__/transferLayout.test.ts.
      */}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.container,
          { paddingTop: insets.top + 24, paddingBottom: Math.max(insets.bottom, 12) + 16 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        <TouchableOpacity onPress={() => router.back()} style={styles.back} hitSlop={10} accessibilityLabel="Go back">
          <Feather name="chevron-left" size={24} color={colors.foreground} />
        </TouchableOpacity>

        {!sent ? (
          <>
            <View style={styles.header}>
              <View style={[styles.icon, { backgroundColor: `${colors.primary}18` }]}>
                <Feather name="mail" size={26} color={colors.primary} />
              </View>
              <Text style={[styles.title, { color: colors.foreground }]}>Forgot password?</Text>
              <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
                Enter your email and we'll send you a reset link.
              </Text>
            </View>

            <View style={styles.form}>
              <FormInput
                label="Email address"
                placeholder="you@example.com"
                value={email}
                onChangeText={setEmail}
                autoCapitalize="none"
                autoComplete="email"
                keyboardType="email-address"
                leftIcon={<Feather name="mail" size={16} color={colors.mutedForeground} />}
              />
              <Button
                title="Send reset link"
                onPress={() => mutation.mutate()}
                loading={mutation.isPending}
                disabled={!canSubmit}
                size="lg"
              />
            </View>
          </>
        ) : (
          <View style={styles.sentBlock}>
            <View style={[styles.icon, { backgroundColor: `${colors.success}18` }]}>
              <Feather name="check-circle" size={28} color={colors.success} />
            </View>
            <Text style={[styles.title, { color: colors.foreground }]}>Check your email</Text>
            <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
              If an account with that email exists, we've sent a password reset link. It expires in 1 hour.
              Open the link on this device to set a new password.
            </Text>

            {devLink && (
              <TouchableOpacity
                style={[styles.devBox, { backgroundColor: `${colors.warning}12`, borderColor: `${colors.warning}40` }]}
                onPress={() => Linking.openURL(devLink)}
              >
                <Text style={[styles.devLabel, { color: colors.warning }]}>Dev mode — no email service configured</Text>
                <Text style={[styles.devLink, { color: colors.primary }]} numberOfLines={2}>
                  Tap here to reset your password
                </Text>
              </TouchableOpacity>
            )}

            <Button
              title="Back to sign in"
              variant="outline"
              onPress={() => router.replace('/(auth)/login')}
              style={{ marginTop: 8, alignSelf: 'stretch' }}
            />
          </View>
        )}

        <View style={styles.footer}>
          <TouchableOpacity onPress={() => router.replace('/(auth)/login')} hitSlop={8}>
            <Text style={[styles.link, { color: colors.primary }]}>Back to sign in</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { paddingHorizontal: 24, gap: 28, flexGrow: 1 },
  back: { alignSelf: 'flex-start' },
  header: { alignItems: 'center', gap: 10 },
  icon: { width: 56, height: 56, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 24, textAlign: 'center' },
  subtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  form: { gap: 18 },
  sentBlock: { alignItems: 'center', gap: 12 },
  devBox: { alignSelf: 'stretch', borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 12, gap: 4 },
  devLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11 },
  devLink: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  footer: { flexDirection: 'row', justifyContent: 'center', marginTop: 'auto', paddingBottom: 24 },
  link: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});
