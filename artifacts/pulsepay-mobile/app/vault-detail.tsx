import React, { useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { api, formatNaira } from '@/lib/api';
import { PinPad } from '@/components/PinPad';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { VaultItem } from '@/components/VaultItem';
import { toUserMessage } from '@/lib/errors';
import type { Vault } from '@/lib/types';

type Mode = 'detail' | 'deposit' | 'withdraw';

export default function VaultDetailScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyPin } = useAuth();
  const params = useLocalSearchParams<{ id: string }>();

  const [mode, setMode] = useState<Mode>('detail');
  const [depositAmount, setDepositAmount] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [pinError, setPinError] = useState('');
  const [loading, setLoading] = useState(false);

  const vaultQ = useQuery({
    queryKey: ['vault', params.id],
    queryFn: () => api.get<Vault>(`/api/vault/${params.id}`),
    enabled: !!params.id,
  });

  const vault = vaultQ.data;

  const handleDeposit = async (pin: string) => {
    const pinCheck = await verifyPin(pin);
    if (!pinCheck.valid) {
      setPinError(pinCheck.message ?? 'Incorrect PIN');
      return;
    }
    setLoading(true);
    try {
      await api.post(`/api/vault/${params.id}/deposit`, { amount: parseFloat(depositAmount), pin });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await vaultQ.refetch();
      setMode('detail');
      setDepositAmount('');
    } catch (err: any) {
      setPinError(err?.message || 'Deposit failed');
    } finally {
      setLoading(false);
    }
  };

  const handleWithdraw = async (pin: string) => {
    const pinCheck = await verifyPin(pin);
    if (!pinCheck.valid) {
      setPinError(pinCheck.message ?? 'Incorrect PIN');
      return;
    }
    setLoading(true);
    try {
      await api.post(`/api/vault/${params.id}/withdraw`, { amount: parseFloat(withdrawAmount), pin });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await vaultQ.refetch();
      setMode('detail');
      setWithdrawAmount('');
    } catch (err: any) {
      setPinError(err?.message || 'Withdrawal failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => (mode === 'detail' ? router.back() : setMode('detail'))} style={styles.back}>
          <Feather name={mode === 'detail' ? 'x' : 'arrow-left'} size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>{vault?.name ?? 'Vault'}</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {/*
          Loading and failure are RENDERED now.
          
          This screen had one guard — `{vault && mode === 'detail' && …}` — and no branch
          for pending or error. So while the query was in flight, and for ever after it
          failed, the ScrollView had zero children and the customer saw a correct header
          above an empty black screen with nothing to read and nothing to tap. It was
          failing permanently, because `GET /api/vault/:id` did not exist on the server.
          
          The missing route is fixed too, but the screen must not depend on that: a screen
          that renders nothing on error cannot tell anybody what went wrong.
        */}
        {vaultQ.isLoading && !vault ? (
          <View style={styles.stateWrap}>
            <ActivityIndicator color={colors.primary} />
          </View>
        ) : vaultQ.isError && !vault ? (
          <View style={styles.stateWrap}>
            <Feather name="alert-circle" size={26} color={colors.mutedForeground} />
            <Text style={[styles.stateTitle, { color: colors.foreground }]}>
              We could not load this vault
            </Text>
            <Text style={[styles.stateBody, { color: colors.mutedForeground }]}>
              {toUserMessage(vaultQ.error)}
            </Text>
            <TouchableOpacity
              onPress={() => void vaultQ.refetch()}
              style={[styles.retry, { borderColor: colors.primary }]}
              accessibilityRole="button"
              testID="button-vault-retry"
            >
              <Text style={[styles.retryText, { color: colors.primary }]}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {vault && mode === 'detail' && (
          <>
            <VaultItem vault={vault} />

            <View style={[styles.statsRow, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              <View style={styles.stat}>
                <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Saved</Text>
                <Text style={[styles.statValue, { color: colors.foreground }]}>{formatNaira(vault.balance)}</Text>
              </View>
              <View style={[styles.divider, { backgroundColor: colors.border }]} />
              <View style={styles.stat}>
                <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Target</Text>
                <Text style={[styles.statValue, { color: colors.foreground }]}>{formatNaira(vault.target)}</Text>
              </View>
              <View style={[styles.divider, { backgroundColor: colors.border }]} />
              <View style={styles.stat}>
                <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Remaining</Text>
                <Text style={[styles.statValue, { color: colors.primary }]}>{formatNaira(Math.max(0, vault.target - vault.balance))}</Text>
              </View>
            </View>

            <View style={styles.actionRow}>
              <Button title="Deposit" style={styles.halfBtn} onPress={() => { setPinError(''); setMode('deposit'); }} />
              <Button title="Withdraw" variant="outline" style={styles.halfBtn} onPress={() => { setPinError(''); setMode('withdraw'); }} />
            </View>
          </>
        )}

        {mode === 'deposit' && (
          <>
            <FormInput
              label="Amount to deposit (₦)"
              placeholder="0.00"
              value={depositAmount}
              onChangeText={(t) => setDepositAmount(t.replace(/[^0-9.]/g, ''))}
              keyboardType="decimal-pad"
              leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
            />
            <PinPad label="Enter PIN to deposit" onComplete={handleDeposit} error={pinError} loading={loading} />
          </>
        )}

        {mode === 'withdraw' && (
          <>
            <FormInput
              label="Amount to withdraw (₦)"
              placeholder="0.00"
              value={withdrawAmount}
              onChangeText={(t) => setWithdrawAmount(t.replace(/[^0-9.]/g, ''))}
              keyboardType="decimal-pad"
              leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
            />
            <PinPad label="Enter PIN to withdraw" onComplete={handleWithdraw} error={pinError} loading={loading} />
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  // Loading / error states. Centred with room to breathe, because this is the whole
  // screen when it shows — not a strip at the top of populated content.
  stateWrap: { paddingVertical: 40, alignItems: 'center', gap: 10 },
  stateTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  stateBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, textAlign: 'center', lineHeight: 18 },
  retry: { marginTop: 6, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, paddingHorizontal: 18, paddingVertical: 9 },
  retryText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },

  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 16 },
  statsRow: { flexDirection: 'row', padding: 16, borderWidth: StyleSheet.hairlineWidth },
  stat: { flex: 1, alignItems: 'center', gap: 4 },
  statLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  statValue: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  divider: { width: StyleSheet.hairlineWidth, height: '100%' },
  actionRow: { flexDirection: 'row', gap: 12 },
  halfBtn: { flex: 1 },
});
