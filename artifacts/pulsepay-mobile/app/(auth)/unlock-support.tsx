import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import { OtpInput } from '@/components/OtpInput';
import { useSuppressAppLock } from '@/hooks/useSuppressAppLock';
import { apiFetch } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';

/**
 * Emergency Lock with no face to check against (or after duress): PulsePay support confirms the
 * customer's identity. When support has opened the unlock, the customer proves their email here
 * (their password was just accepted); staff then finish it with two approvals.
 */
export default function UnlockSupportScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ maskedEmail?: string; message?: string }>();
  useSuppressAppLock();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const submit = async (value = code) => {
    if (value.length !== 6) return;
    setError('');
    setBusy(true);
    try {
      const r = await apiFetch('/api/auth/locked/email/verify', { method: 'POST', body: JSON.stringify({ code: value }), skipAuthRefresh: true, skipIdentityCheck: true });
      let body: Record<string, unknown> = {};
      try { body = await r.json(); } catch {}
      if (r.ok) { setDone(String(body.message ?? 'Thank you. PulsePay support will finish unlocking your account.')); return; }
      if (body.code === 'SIGN_IN_AGAIN') { router.replace({ pathname: '/(auth)/login', params: { notice: String(body.message ?? '') } }); return; }
      setError(String(body.message ?? 'That code is incorrect or has expired.'));
    } catch (e) {
      setError(toUserMessage(e, 'auth'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.container, { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 32 }]}>
        <TouchableOpacity onPress={() => router.replace('/(auth)/login')} style={styles.back} accessibilityLabel="Back to sign in">
          <Feather name="arrow-left" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <View style={styles.header}>
          <View style={[styles.iconWrap, { backgroundColor: `${colors.primary}18` }]}>
            <Feather name="life-buoy" size={32} color={colors.primary} />
          </View>
          <Text style={[styles.title, { color: colors.foreground }]}>Unlocking with PulsePay support</Text>
          <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
            {done || params.message || `Enter the 6-digit code we emailed to ${params.maskedEmail || 'you'}.`}
          </Text>
        </View>
        {done ? (
          <Button title="Back to sign in" onPress={() => router.replace('/(auth)/login')} size="lg" />
        ) : (
          <>
            <OtpInput value={code} onChange={(v) => { setCode(v); setError(''); if (v.length === 6) void submit(v); }} length={6} editable={!busy} onSubmit={() => void submit()} />
            {error ? <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text> : null}
            <Button title="Confirm" onPress={() => void submit()} loading={busy} disabled={busy || code.length !== 6} size="lg" />
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { flex: 1, paddingHorizontal: 24, gap: 20 },
  back: { width: 40, height: 40, justifyContent: 'center' },
  header: { alignItems: 'center', gap: 12 },
  iconWrap: { width: 72, height: 72, borderRadius: 36, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 22, textAlign: 'center' },
  subtitle: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15, lineHeight: 22, textAlign: 'center' },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5, textAlign: 'center' },
});
