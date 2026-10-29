import React, { useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { router } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { api } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';
import { appAlert } from '@/lib/appDialog';

interface DeletionStatus {
  state: 'ACTIVE' | 'DELETION_REQUESTED' | 'RESTRICTED' | 'ELIGIBLE_FOR_ERASURE';
  effectiveAt: string | null;
  canCancel: boolean;
}

const STATUS_KEY = ['account-deletion-status'] as const;

function longDate(iso: string | null): string {
  if (!iso) return 'soon';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? 'soon'
    : d.toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' });
}

/**
 * Close account. The server keeps a 14-day window to change your mind, then restricts the account
 * and erases contact details; financial and identity records are kept as the law requires.
 */
export default function CloseAccountScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const [password, setPassword] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');

  const statusQ = useQuery({
    queryKey: STATUS_KEY,
    queryFn: () => api.get<DeletionStatus>('/api/auth/account/deletion-status'),
  });

  const close = useMutation({
    mutationFn: () => api.delete<{ effectiveAt: string }>('/api/auth/account', { password, reason: reason.trim() || undefined }),
    onSuccess: async (r) => {
      setPassword('');
      await qc.invalidateQueries({ queryKey: STATUS_KEY });
      appAlert(
        'Account closure scheduled',
        `Your account will close on ${longDate(r?.effectiveAt ?? null)}. Until then you can come back here and keep it.`,
      );
    },
    onError: (e) => setError(toUserMessage(e, 'generic')),
  });

  const keep = useMutation({
    mutationFn: () => api.post('/api/auth/account/cancel-deletion', {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: STATUS_KEY });
      appAlert('Your account stays open', 'The closure has been cancelled.');
    },
    onError: (e) => appAlert('Could not cancel', toUserMessage(e, 'generic')),
  });

  const confirm = () => {
    setError('');
    if (!password) {
      setError('Enter your password to confirm.');
      return;
    }
    appAlert(
      'Close your PulsePay account?',
      'You will have 14 days to change your mind. After that you cannot sign in, and this cannot be undone.',
      [
        { text: 'Keep my account', style: 'cancel' },
        { text: 'Close account', style: 'destructive', onPress: () => close.mutate() },
      ],
    );
  };

  const pending = statusQ.data?.state === 'DELETION_REQUESTED';

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Close account" />
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]} keyboardShouldPersistTaps="handled">
        {statusQ.isLoading ? (
          <ActivityIndicator style={{ marginTop: 40 }} color={colors.primary} />
        ) : pending ? (
          <>
            <View style={[styles.iconDisc, { backgroundColor: `${colors.warning}1F` }]}>
              <Feather name="clock" size={28} color={colors.warning} />
            </View>
            <Text style={[styles.title, { color: colors.foreground }]}>Closure scheduled</Text>
            <Text style={[styles.body, { color: colors.mutedForeground }]}>
              Your account will close on {longDate(statusQ.data?.effectiveAt ?? null)}. Changed your mind? Keep it open below.
            </Text>
            {statusQ.data?.canCancel ? (
              <Button title="Keep my account" onPress={() => keep.mutate()} loading={keep.isPending} testID="close-account-keep" />
            ) : null}
          </>
        ) : (
          <>
            <View style={[styles.iconDisc, { backgroundColor: `${colors.destructive}1F` }]}>
              <Feather name="user-x" size={28} color={colors.destructive} />
            </View>
            <Text style={[styles.title, { color: colors.foreground }]}>Before you go</Text>
            <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
              {[
                ['wallet', 'Move any money out first. An account with a balance cannot be closed.'],
                ['clock', 'You have 14 days to change your mind and keep the account.'],
                ['lock', 'After that you can no longer sign in, and your contact details are erased.'],
                ['file-text', 'Transaction and identity records are kept for the period the law requires, then removed.'],
              ].map(([icon, text]) => (
                <View key={icon} style={styles.point}>
                  <Feather name={icon as any} size={16} color={colors.primaryFill} />
                  <Text style={[styles.pointText, { color: colors.foreground }]}>{text}</Text>
                </View>
              ))}
            </View>

            <Text style={[styles.label, { color: colors.foreground }]}>Why are you leaving? (optional)</Text>
            <TextInput
              value={reason}
              onChangeText={setReason}
              placeholder="Tell us what we could do better"
              placeholderTextColor={colors.mutedForeground}
              maxLength={300}
              style={[styles.input, { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground }]}
            />
            <Text style={[styles.label, { color: colors.foreground }]}>Password</Text>
            <TextInput
              value={password}
              onChangeText={(t) => { setPassword(t); setError(''); }}
              secureTextEntry
              autoCapitalize="none"
              autoComplete="current-password"
              placeholder="Enter your password"
              placeholderTextColor={colors.mutedForeground}
              style={[styles.input, { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground }]}
              testID="close-account-password"
            />
            {error ? <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text> : null}
            <Button title="Close my account" variant="destructive" onPress={confirm} loading={close.isPending} testID="close-account-submit" />
            <Button title="Keep my account" variant="ghost" onPress={() => router.back()} />
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 16, gap: 12 },
  iconDisc: { width: 64, height: 64, borderRadius: 32, alignItems: 'center', justifyContent: 'center', alignSelf: 'center', marginTop: 8 },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20, textAlign: 'center' },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20, textAlign: 'center', marginBottom: 8 },
  card: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, padding: 16, gap: 14 },
  point: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  pointText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 19 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, marginTop: 6 },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, paddingHorizontal: 14, height: 50, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
});
