import React, { useMemo } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { api, formatNaira } from '@/lib/api';
import { VaultItem } from '@/components/VaultItem';
import { Button } from '@/components/Button';
import {
  payoutEtaLabel,
  pendingPayoutFor,
  toVaultPayouts,
  toVaults,
  withPendingPayouts,
} from '@/lib/vaultLogic';

export default function VaultScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();

  const vaultQ = useQuery({
    queryKey: ['vaults'],
    queryFn: async () => toVaults(await api.get<unknown>('/api/vault')),
    retry: 1,
  });

  const payoutsQ = useQuery({
    queryKey: ['vault-payouts'],
    queryFn: async () => toVaultPayouts(await api.get<unknown>('/api/vault/payouts')),
    retry: 1,
    refetchInterval: 30_000,
  });

  const payouts = payoutsQ.data ?? [];
  const vaults = useMemo(
    () => withPendingPayouts(vaultQ.data ?? [], payouts),
    [vaultQ.data, payouts],
  );

  const totalSaved = useMemo(
    () => vaults.reduce((sum, v) => sum + (Number.isFinite(v.balance) ? v.balance : 0), 0),
    [vaults],
  );

  const loading = vaultQ.isLoading;
  const failed = vaultQ.isError && !vaultQ.data;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back} testID="vault-close">
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Pulse Vault</Text>
        <TouchableOpacity
          onPress={() => router.push('/vault-create')}
          style={styles.back}
          testID="vault-new-icon"
          accessibilityLabel="Create a new vault"
        >
          <Feather name="plus" size={22} color={colors.primary} />
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {loading ? (
          <View style={styles.centre}>
            <ActivityIndicator color={colors.primary} />
          </View>
        ) : failed ? (
          <View style={[styles.notice, { borderColor: colors.warning, backgroundColor: `${colors.warning}12`, borderRadius: colors.radius }]}>
            <Text style={[styles.noticeTitle, { color: colors.foreground }]}>Could not load your vaults</Text>
            <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
              Check your connection and try again. Nothing has changed with your vaults.
            </Text>
            <Button title="Try again" variant="outline" onPress={() => void vaultQ.refetch()} />
          </View>
        ) : vaults.length === 0 ? (
          <View style={styles.empty}>
            <View style={[styles.emptyIcon, { backgroundColor: `${colors.primary}18` }]}>
              <Feather name="target" size={40} color={colors.primary} />
            </View>
            <Text style={[styles.emptyTitle, { color: colors.foreground }]}>No vaults yet</Text>
            <Text style={[styles.emptyBody, { color: colors.mutedForeground }]}>
              {}
              A vault locks money away towards a goal and keeps it out of easy reach until you
              release it. No interest, no returns — the lock is the point.
            </Text>
            <Button
              title="Create a vault"
              onPress={() => router.push('/vault-create')}
              testID="vault-create-empty"
              style={styles.emptyCta}
            />
          </View>
        ) : (
          <>
            {}
            <View style={[styles.summary, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              <Text style={[styles.summaryLabel, { color: colors.mutedForeground }]}>Total saved</Text>
              <Text style={[styles.summaryValue, { color: colors.foreground }]}>{formatNaira(totalSaved)}</Text>
              <Text style={[styles.summaryHint, { color: colors.mutedForeground }]}>
                across {vaults.length} {vaults.length === 1 ? 'vault' : 'vaults'}
              </Text>
            </View>

            <View style={styles.list}>
              {vaults.map((v) => (
                <VaultItem
                  key={v.id}
                  vault={v}
                  footnote={(() => {
                    const p = pendingPayoutFor(payouts, v.id);
                    return p ? `${payoutEtaLabel(p)} — tap to cancel` : undefined;
                  })()}
                  onPress={() =>
                    router.push({ pathname: '/vault-detail', params: { id: String(v.id) } })
                  }
                />
              ))}
            </View>

            <Button
              title="New vault"
              variant="outline"
              onPress={() => router.push('/vault-create')}
              testID="vault-create-cta"
            />
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: {
    paddingHorizontal: 20,
    paddingBottom: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 16, flexGrow: 1 },
  centre: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingTop: 60 },
  summary: { padding: 18, borderWidth: StyleSheet.hairlineWidth, gap: 4 },
  summaryLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  summaryValue:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 28, letterSpacing: 0 },
  summaryHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  list: { gap: 10 },
  notice: { padding: 18, borderWidth: 1, gap: 10 },
  noticeTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  noticeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 12, paddingTop: 40 },
  emptyIcon: { width: 84, height: 84, borderRadius: 42, alignItems: 'center', justifyContent: 'center', marginBottom: 6 },
  emptyTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20, letterSpacing: 0 },
  emptyBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 21, textAlign: 'center' },
  emptyCta: { marginTop: 16, width: '100%' },
});
