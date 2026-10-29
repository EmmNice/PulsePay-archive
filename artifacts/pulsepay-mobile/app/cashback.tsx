import React, { useCallback, useState } from 'react';
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { api, formatDate, formatNaira } from '@/lib/api';

export type CashbackKind = 'EARN' | 'REDEEM' | 'RESTORE' | 'REVERSAL';

export interface CashbackSummary {
  balance: number;
  pending: number;
  entries: {
    id: number;
    kind: CashbackKind;
    amount: number;
    transactionId: number | null;
    balanceAfter: number;
    percent: number | null;
    note: string | null;
    createdAt: string;
  }[];
}

export const CASHBACK_QUERY_KEY = ['cashback'] as const;

/** How each movement reads to the customer, and which way it moved the balance. */
export function cashbackEntryLabel(kind: CashbackKind, percent: number | null): { title: string; sign: '+' | '-'; icon: 'gift' | 'smartphone' | 'rotate-ccw' | 'minus-circle' } {
  switch (kind) {
    case 'EARN':
      return { title: percent ? `Cashback earned (${percent}%)` : 'Cashback earned', sign: '+', icon: 'gift' };
    case 'REDEEM':
      return { title: 'Used on a purchase', sign: '-', icon: 'smartphone' };
    case 'RESTORE':
      return { title: 'Returned after a refund', sign: '+', icon: 'rotate-ccw' };
    default:
      return { title: 'Taken back after a refund', sign: '-', icon: 'minus-circle' };
  }
}

function CashbackScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { data, isLoading, isError, refetch } = useQuery<CashbackSummary>({
    queryKey: CASHBACK_QUERY_KEY,
    queryFn: () => api.get<CashbackSummary>('/api/cashback'),
    staleTime: 30_000,
  });
  // The spinner shows only when the customer pulls to refresh, never for a background update,
  // the same as Home and Transactions.
  const [pulling, setPulling] = useState(false);
  const onPull = useCallback(async () => {
    setPulling(true);
    try {
      await refetch();
    } finally {
      setPulling(false);
    }
  }, [refetch]);
  const entries = data?.entries ?? [];

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Cashback" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad }]}
        refreshControl={<RefreshControl refreshing={pulling} onRefresh={() => void onPull()} tintColor={colors.primary} />}
        showsVerticalScrollIndicator={false}
      >
        <View style={[styles.hero, { backgroundColor: colors.card, borderColor: colors.border }]} testID="cashback-balance">
          <Text style={[styles.heroLabel, { color: colors.mutedForeground }]}>Cashback balance</Text>
          {data === undefined && !isError ? (
            <ActivityIndicator color={colors.primary} style={{ marginVertical: 10 }} />
          ) : (
            <Text style={[styles.heroAmount, { color: colors.foreground }]}>{formatNaira(data?.balance ?? 0)}</Text>
          )}
          {data && data.pending > 0 ? (
            <Text style={[styles.heroPending, { color: colors.mutedForeground }]} testID="cashback-pending">
              {formatNaira(data.pending)} on its way from purchases still being delivered
            </Text>
          ) : null}
          <Text style={[styles.heroNote, { color: colors.mutedForeground }]}>
            Earned on airtime and data. Use it on your next airtime or data purchase: switch on "Use cashback" at checkout.
          </Text>
          <View style={styles.heroActions}>
            <Button title="Buy airtime" onPress={() => router.push('/airtime')} style={{ flex: 1 }} />
            <Button title="Buy data" variant="outline" onPress={() => router.push('/data-plans')} style={{ flex: 1 }} />
          </View>
        </View>

        <Text style={[styles.section, { color: colors.mutedForeground }]}>HISTORY</Text>
        {isError ? (
          <TouchableOpacity onPress={() => void refetch()} style={styles.empty} accessibilityRole="button">
            <Text style={[styles.emptyTitle, { color: colors.foreground }]}>Could not load your cashback</Text>
            <Text style={[styles.emptyBody, { color: colors.primary }]}>Tap to try again</Text>
          </TouchableOpacity>
        ) : !isLoading && entries.length === 0 ? (
          <View style={styles.empty} testID="cashback-empty">
            <Feather name="gift" size={22} color={colors.mutedForeground} />
            <Text style={[styles.emptyTitle, { color: colors.foreground }]}>No cashback yet</Text>
            <Text style={[styles.emptyBody, { color: colors.mutedForeground }]}>
              Buy airtime or data on a network with cashback and it shows up here once it's delivered.
            </Text>
          </View>
        ) : (
          <View style={[styles.list, { backgroundColor: colors.card, borderColor: colors.border }]}>
            {entries.map((e, i) => {
              const label = cashbackEntryLabel(e.kind, e.percent);
              return (
                <View
                  key={e.id}
                  style={[styles.row, i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border }]}
                  testID={`cashback-entry-${e.id}`}
                >
                  <View style={[styles.rowIcon, { backgroundColor: `${colors.primaryFill}26` }]}>
                    <Feather name={label.icon} size={16} color={colors.primaryFill} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[styles.rowTitle, { color: colors.foreground }]} numberOfLines={1}>{label.title}</Text>
                    <Text style={[styles.rowSub, { color: colors.mutedForeground }]}>{formatDate(e.createdAt)}</Text>
                  </View>
                  <Text style={[styles.rowAmount, { color: colors.foreground }]}>
                    {label.sign}{formatNaira(e.amount)}
                  </Text>
                </View>
              );
            })}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: 20, gap: 12 },
  hero: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 18, alignItems: 'center', gap: 6 },
  heroLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  heroAmount: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 30 },
  heroPending: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, textAlign: 'center' },
  heroNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, textAlign: 'center', lineHeight: 18, marginTop: 4 },
  heroActions: { flexDirection: 'row', gap: 10, alignSelf: 'stretch', marginTop: 10 },
  section: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11, letterSpacing: 0.8, marginTop: 8 },
  list: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  rowIcon: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  rowTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  rowSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 2 },
  rowAmount: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14 },
  empty: { alignItems: 'center', gap: 6, paddingVertical: 28, paddingHorizontal: 20 },
  emptyTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  emptyBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, textAlign: 'center', lineHeight: 19 },
});

export default function CashbackScreenRoute() {
  return <CashbackScreen key={useScreenInstance('/cashback')} />;
}
