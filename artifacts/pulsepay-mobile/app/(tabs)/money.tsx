import React, { useMemo } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useTabBarScroll } from '@/context/TabBarVisibilityContext';
import { api, formatNaira } from '@/lib/api';
import {
  categoryVisual,
  spendByCategory,
  summariseMoney,
  type RawTransaction,
} from '@/lib/transactionsLogic';
import type { Transaction, Wallet } from '@/lib/types';
import { FinMark } from '@/components/brand/FinMark';

/**
 * Money — where the customer's money went.
 *
 * Mobile had no equivalent of web's `/money` page at all. The tab bar instead
 * carried a "Bills" tab whose four options were already the first four Quick
 * Actions on Home, so a whole tab slot was spent on a duplicate while the one
 * screen a customer opens to answer "what am I spending on?" did not exist.
 *
 * Every figure here is derived from the real `/api/transactions` rows through
 * the shared helpers in `lib/transactionsLogic` — the same helpers web uses, so
 * the two platforms cannot report different spending for the same account.
 * There is no synthetic analytics data anywhere on this screen.
 *
 * The two exclusions (unsettled rows, and internal wallet↔card / wallet↔vault
 * moves) are DISCLOSED on screen rather than silently applied, because a total
 * that quietly disagrees with the transaction list is worse than no total.
 */
export default function MoneyScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();
  const tabBarScroll = useTabBarScroll();

  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<Wallet>('/api/wallet'),
    retry: 1,
  });

  const txQ = useQuery({
    queryKey: ['transactions'],
    queryFn: () => api.get<Transaction[]>('/api/transactions'),
    retry: 1,
  });

  const myWalletId = walletQ.data?.id ?? null;
  const txs = (txQ.data ?? []) as RawTransaction[];

  const summary = useMemo(() => summariseMoney(txs, myWalletId), [txs, myWalletId]);
  const categories = useMemo(() => spendByCategory(txs, myWalletId), [txs, myWalletId]);

  const excluded = summary.unsettledCount + summary.internalCount;

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 20, paddingBottom: tabBarClearance }]}
      refreshControl={
        <RefreshControl
          refreshing={txQ.isRefetching}
          onRefresh={() => {
            void txQ.refetch();
            void walletQ.refetch();
          }}
          tintColor={colors.primary}
        />
      }
      showsVerticalScrollIndicator={false}
      {...tabBarScroll}
    >
      <View>
        <Text style={[styles.heading, { color: colors.foreground }]}>Money</Text>
        <Text style={[styles.sub, { color: colors.mutedForeground }]}>Where your money went</Text>
      </View>

      {txQ.isLoading ? (
        <ActivityIndicator style={{ marginTop: 40 }} color={colors.primary} />
      ) : txQ.isError ? (
        <View style={[styles.notice, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Text style={[styles.noticeTitle, { color: colors.foreground }]}>Couldn't load your activity</Text>
          <TouchableOpacity onPress={() => txQ.refetch()}>
            <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <>
          {/* In / out */}
          <View style={styles.flowRow}>
            <View style={[styles.flowCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={[styles.flowIcon, { backgroundColor: `${colors.success}18` }]}>
                <Feather name="arrow-down-left" size={15} color={colors.success} />
              </View>
              <Text style={[styles.flowLabel, { color: colors.mutedForeground }]}>Money in</Text>
              <Text style={[styles.flowValue, { color: colors.foreground }]}>{formatNaira(summary.moneyIn)}</Text>
            </View>
            <View style={[styles.flowCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={[styles.flowIcon, { backgroundColor: `${colors.primary}18` }]}>
                <Feather name="arrow-up-right" size={15} color={colors.primary} />
              </View>
              <Text style={[styles.flowLabel, { color: colors.mutedForeground }]}>Money out</Text>
              <Text style={[styles.flowValue, { color: colors.foreground }]}>{formatNaira(summary.moneyOut)}</Text>
            </View>
          </View>

          {/* Net */}
          <View style={[styles.netCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.netLabel, { color: colors.mutedForeground }]}>Net change</Text>
            <Text
              style={[
                styles.netValue,
                { color: summary.net >= 0 ? colors.success : colors.foreground },
              ]}
            >
              {summary.net >= 0 ? '+' : '−'}
              {formatNaira(Math.abs(summary.net))}
            </Text>
          </View>

          {/* Spending breakdown */}
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Spending by category</Text>
            {categories.length === 0 ? (
              <View style={[styles.notice, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
                  No spending recorded yet. Once you start paying bills or sending money, the breakdown
                  appears here.
                </Text>
              </View>
            ) : (
              <View style={[styles.catCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
                {categories.map((c, i) => (
                  <View
                    key={c.category}
                    style={[
                      styles.catRow,
                      i < categories.length - 1 && {
                        borderBottomWidth: StyleSheet.hairlineWidth,
                        borderBottomColor: colors.border,
                      },
                    ]}
                  >
                    {/*
                      A micro-icon per category, so a row is identifiable before its label
                      is read. The glyph and the tone come from `categoryVisual` — see
                      lib/transactionsLogic.ts for why they are not taken from `TX_META`,
                      whose icons describe the direction of one movement rather than the
                      kind of spending a category heading names.

                      The tone is a palette ROLE, resolved here, so the pure module stays
                      free of `useColors` and the colours stay theme-aware.
                    */}
                    {(() => {
                      const visual = categoryVisual(c.category);
                      const hue =
                        visual.tone === 'success'
                          ? colors.success
                          : visual.tone === 'warning'
                            ? colors.warning
                            : visual.tone === 'muted'
                              ? colors.mutedForeground
                              : colors.primary;
                      return (
                        <View style={[styles.catIcon, { backgroundColor: `${hue}1F` }]}>
                          <Feather
                            name={visual.icon as keyof typeof Feather.glyphMap}
                            size={16}
                            color={hue}
                          />
                        </View>
                      );
                    })()}
                    <View style={{ flex: 1, gap: 6 }}>
                      <View style={styles.catHead}>
                        <Text style={[styles.catLabel, { color: colors.foreground }]}>{c.label}</Text>
                        <Text style={[styles.catTotal, { color: colors.foreground }]}>{formatNaira(c.total)}</Text>
                      </View>
                      {/* Share of spending, as a bar. Width is the real
                          percentage — never a fixed or decorative value. */}
                      <View style={[styles.barTrack, { backgroundColor: colors.muted }]}>
                        <View
                          style={[styles.barFill, { width: `${c.percent}%`, backgroundColor: colors.primary }]}
                        />
                      </View>
                      <Text style={[styles.catMeta, { color: colors.mutedForeground }]}>
                        {c.percent}% · {c.count} transaction{c.count === 1 ? '' : 's'}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            )}
          </View>

          {/*
            Disclose the exclusions. A customer comparing these totals against
            their transaction list will find rows that are not counted, and being
            told why is the difference between a trustworthy figure and a
            suspicious one.
          */}
          {excluded > 0 && (
            <View style={[styles.notice, { backgroundColor: colors.muted, borderColor: colors.border }]}>
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
                {summary.unsettledCount > 0 && (
                  <>
                    {summary.unsettledCount} unsettled transaction
                    {summary.unsettledCount === 1 ? '' : 's'} not counted (pending or failed money has not
                    moved).
                  </>
                )}
                {summary.unsettledCount > 0 && summary.internalCount > 0 ? ' ' : ''}
                {summary.internalCount > 0 && (
                  <>
                    {summary.internalCount} transfer{summary.internalCount === 1 ? '' : 's'} between your own
                    wallet, cards and vaults not counted — that money has not left your account.
                  </>
                )}
              </Text>
            </View>
          )}

          {/* Statement / full history */}
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Statement</Text>
            <View style={[styles.catCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <TouchableOpacity
                style={[styles.linkRow, { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border }]}
                onPress={() => router.push('/transactions')}
              >
                <View style={[styles.linkIcon, { backgroundColor: `${colors.primary}15` }]}>
                  <Feather name="list" size={16} color={colors.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.linkLabel, { color: colors.foreground }]}>All transactions</Text>
                  <Text style={[styles.linkDesc, { color: colors.mutedForeground }]}>
                    Full history, searchable and filterable
                  </Text>
                </View>
                <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
              </TouchableOpacity>
              {/*
                Kept even though Fin now has its own tab. This row is contextual — it sits
                under the statement links, at the moment somebody is already looking at
                their spending — which is a different job from the tab, the way "See all"
                on Home is a different job from the Transactions screen in Services.
                The generic `zap` glyph is replaced by Fin's own mark now that one exists.
              */}
              <TouchableOpacity style={styles.linkRow} onPress={() => router.push('/(tabs)/fin')}>
                <View style={[styles.linkIcon, { backgroundColor: `${colors.primary}15` }]}>
                  <FinMark size={16} color={colors.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.linkLabel, { color: colors.foreground }]}>Ask Fin</Text>
                  <Text style={[styles.linkDesc, { color: colors.mutedForeground }]}>
                    Ask questions about your spending
                  </Text>
                </View>
                <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
              </TouchableOpacity>
            </View>
          </View>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 18 },
  heading: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  sub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, marginTop: 2 },
  flowRow: { flexDirection: 'row', gap: 12 },
  flowCard: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    padding: 14,
    gap: 6,
  },
  flowIcon: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  flowLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  flowValue: { fontFamily: 'Outfit_700Bold', fontSize: 18 },
  netCard: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  netLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  netValue: { fontFamily: 'Outfit_700Bold', fontSize: 18 },
  section: { gap: 10 },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  catCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, overflow: 'hidden' },
  catRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 14, paddingVertical: 13 },
  /* `alignItems: flex-start` on the row plus a small top nudge, so the icon sits on the
     LABEL's baseline rather than being centred against a three-line block. */
  catIcon: { width: 32, height: 32, borderRadius: 11, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  catHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  catLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  catTotal: { fontFamily: 'Outfit_600SemiBold', fontSize: 14 },
  barTrack: { height: 5, borderRadius: 3, overflow: 'hidden' },
  barFill: { height: 5, borderRadius: 3 },
  catMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  notice: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 14, gap: 6 },
  noticeTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  noticeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  linkRow: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  linkIcon: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  linkLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  linkDesc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 1 },
});
