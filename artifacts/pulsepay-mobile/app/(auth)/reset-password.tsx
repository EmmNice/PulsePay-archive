import React, { useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { api, ApiError } from '@/lib/api';
import { normaliseResetToken, validateResetPassword } from '@/lib/authRecoveryLogic';

export default function ResetPasswordScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ token?: string }>();
  const token = normaliseResetToken(params.token);

  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const validation = validateResetPassword({ newPassword, confirmPassword });

  const mutation = useMutation({
    mutationFn: () => api.post('/api/auth/reset-password', { token, newPassword }),
    onSuccess: () => {
      setError(null);
      setDone(true);
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not reset your password. Please try again.'),
  });

  // No token → the link is missing or malformed.
  if (!token) {
    return (
      <View style={[styles.flex, styles.centered, { backgroundColor: colors.background }]}>
        <View style={[styles.icon, { backgroundColor: `${colors.destructive}18` }]}>
          <Feather name="x-circle" size={28} color={colors.destructive} />
        </View>
        <Text style={[styles.title, { color: colors.foreground }]}>Invalid link</Text>
        <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
          This reset link is missing or malformed.
        </Text>
        <Button
          title="Request a new link"
          onPress={() => router.replace('/(auth)/forgot-password')}
          style={{ marginTop: 12, alignSelf: 'stretch' }}
        />
      </View>
    );
  }

  if (done) {
    return (
      <View style={[styles.flex, styles.centered, { backgroundColor: colors.background }]}>
        <View style={[styles.icon, { backgroundColor: `${colors.success}18` }]}>
          <Feather name="check-circle" size={28} color={colors.success} />
        </View>
        <Text style={[styles.title, { color: colors.foreground }]}>Password reset</Text>
        <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
          Your password has been updated. You can now sign in.
        </Text>
        <Button
          title="Sign in now"
          onPress={() => router.replace('/(auth)/login')}
          style={{ marginTop: 12, alignSelf: 'stretch' }}
        />
      </View>
    );
  }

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
        <View style={styles.header}>
          <View style={[styles.icon, { backgroundColor: `${colors.primary}18` }]}>
            <Feather name="lock" size={26} color={colors.primary} />
          </View>
          <Text style={[styles.title, { color: colors.foreground }]}>Set new password</Text>
          <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
            Choose a strong password for your account.
          </Text>
        </View>

        <View style={styles.form}>
          <FormInput
            label="New password"
            placeholder="At least 8 characters"
            value={newPassword}
            onChangeText={setNewPassword}
            secureTextEntry
            autoComplete="new-password"
            leftIcon={<Feather name="lock" size={16} color={colors.mutedForeground} />}
            error={newPassword.length > 0 ? validation.errors.newPassword : undefined}
          />
          <FormInput
            label="Confirm new password"
            placeholder="Repeat new password"
            value={confirmPassword}
            onChangeText={setConfirmPassword}
            secureTextEntry
            autoComplete="new-password"
            leftIcon={<Feather name="lock" size={16} color={colors.mutedForeground} />}
            error={confirmPassword.length > 0 ? validation.errors.confirmPassword : undefined}
          />

          {error && (
            <View style={[styles.errorBox, { backgroundColor: `${colors.destructive}15` }]}>
              <Feather name="alert-circle" size={14} color={colors.destructive} />
              <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text>
            </View>
          )}

          <Button
            title="Reset password"
            onPress={() => {
              setError(null);
              mutation.mutate();
            }}
            loading={mutation.isPending}
            disabled={!validation.valid || mutation.isPending}
            size="lg"
          />
        </View>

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
  centered: { alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, gap: 10 },
  container: { paddingHorizontal: 24, gap: 28, flexGrow: 1 },
  header: { alignItems: 'center', gap: 10 },
  icon: { width: 56, height: 56, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 24, textAlign: 'center' },
  subtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  form: { gap: 18 },
  errorBox: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12, borderRadius: 10 },
  errorText: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  footer: { flexDirection: 'row', justifyContent: 'center', marginTop: 'auto', paddingBottom: 24 },
  link: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});
