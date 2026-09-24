import React, { useState } from 'react';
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
import { api, formatNaira } from '@/lib/api';
import { useManualRefresh } from '@/lib/useManualRefresh';
import { categoryVisual, formatPercentage } from '@/lib/transactionsLogic';
import {
  currentLagosMonth,
  formatMonthKey,
  shiftMonth,
  type MonthKey,
} from '@workspace/statement-period';

interface MoneySummary {
  moneyIn: number;
  moneyOut: number;
  net: number;
  periodLabel: string;
  month: string | null;
  canGoForward: boolean;
  transactionCount: number;
  categoryBreakdown: Array<{
    category: string;
    label: string;
    total: number;
    count: number;
    percentage: number;
  }>;
  excluded?: {
    unsettled: number;
    internal: number;
    refunds?: number;
  };
}
import { FinMark } from '@/components/brand/FinMark';
import { useScreenInstance } from '@/hooks/useScreenInstance';

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

function monthNameFor(key: MonthKey): string {
  return `${MONTH_NAMES[key.month - 1]} ${key.year}`;
}

function MoneyScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();

  const [month, setMonth] = useState<MonthKey>(() => currentLagosMonth());
  const monthParam = formatMonthKey(month);

  const summaryQ = useQuery({
    queryKey: ['money-summary', monthParam],
    queryFn: () => api.get<MoneySummary>(`/api/money/summary?month=${monthParam}`),
    retry: 1,
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });

  const manual = useManualRefresh(summaryQ.refetch);

  const summary = summaryQ.data;
  const categories = summary?.categoryBreakdown ?? [];
  const excluded = (summary?.excluded?.unsettled ?? 0) + (summary?.excluded?.internal ?? 0);

  const canGoForward = summary ? summary.canGoForward : false;

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 20, paddingBottom: tabBarClearance }]}
      refreshControl={
        <RefreshControl
          refreshing={manual.refreshing}
          onRefresh={manual.onRefresh}
          tintColor={colors.primary}
        />
      }
      showsVerticalScrollIndicator={false}
    >
      <View>
        <Text style={[styles.heading, { color: colors.foreground }]}>Money</Text>
        <Text style={[styles.sub, { color: colors.mutedForeground }]}>Where your money went</Text>
      </View>

      {}
      <View style={[styles.monthBar, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <TouchableOpacity
          onPress={() => setMonth((m) => shiftMonth(m, -1))}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel="Previous month"
          testID="money-month-prev"
          style={styles.monthArrow}
        >
          <Feather name="chevron-left" size={20} color={colors.foreground} />
        </TouchableOpacity>

        <View style={styles.monthCentre}>
          <Text
            style={[styles.monthLabel, { color: colors.foreground }]}
            numberOfLines={1}
            testID="money-month-label"
          >
            {}
            {summary?.periodLabel ?? monthNameFor(month)}
          </Text>
          {}
          {summary && summary.month !== null && summary.month !== monthParam ? (
            <ActivityIndicator size="small" color={colors.mutedForeground} />
          ) : null}
        </View>

        <TouchableOpacity
          onPress={() => canGoForward && setMonth((m) => shiftMonth(m, 1))}
          disabled={!canGoForward}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel="Next month"
          accessibilityState={{ disabled: !canGoForward }}
          testID="money-month-next"
          style={[styles.monthArrow, !canGoForward && styles.monthArrowDisabled]}
        >
          <Feather
            name="chevron-right"
            size={20}
            color={canGoForward ? colors.foreground : colors.mutedForeground}
          />
        </TouchableOpacity>
      </View>

      {summaryQ.isLoading ? (
        <ActivityIndicator style={{ marginTop: 40 }} color={colors.primary} />
      ) : summaryQ.isError || !summary ? (
        <View style={[styles.notice, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Text style={[styles.noticeTitle, { color: colors.foreground }]}>Couldn't load your activity</Text>
          <TouchableOpacity onPress={() => summaryQ.refetch()}>
            <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <>
          {}
          <View style={styles.flowRow}>
            <View style={[styles.flowCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={[styles.flowIcon, { backgroundColor: `${colors.credit}18` }]}>
                <Feather name="arrow-down-left" size={15} color={colors.credit} />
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

          {}
          <View style={[styles.netCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.netLabel, { color: colors.mutedForeground }]}>Net change</Text>
            <Text
              style={[
                styles.netValue,
                { color: summary.net >= 0 ? colors.credit : colors.foreground },
              ]}
            >
              {summary.net >= 0 ? '+' : '−'}
              {formatNaira(Math.abs(summary.net))}
            </Text>
          </View>

          {}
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
                    {}
                    {(() => {
                      const visual = categoryVisual(c.category);
                      const hue =
                        visual.tone === 'success'
                          ? colors.credit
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
                      {}
                      <View style={[styles.barTrack, { backgroundColor: colors.muted }]}>
                        <View
                          style={[styles.barFill, { width: `${c.percentage}%`, backgroundColor: colors.primary }]}
                        />
                      </View>
                      <Text style={[styles.catMeta, { color: colors.mutedForeground }]}>
                        {formatPercentage(c.percentage)}% · {c.count} transaction{c.count === 1 ? '' : 's'}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            )}
          </View>

          {}
          {excluded > 0 && (
            <View style={[styles.notice, { backgroundColor: colors.muted, borderColor: colors.border }]}>
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
                {(summary.excluded?.unsettled ?? 0) > 0 && (
                  <>
                    {(summary.excluded?.unsettled ?? 0)} unsettled transaction
                    {(summary.excluded?.unsettled ?? 0) === 1 ? '' : 's'} not counted — pending, failed or already
                    refunded, so the money has not moved.
                  </>
                )}
                {(summary.excluded?.unsettled ?? 0) > 0 && (summary.excluded?.internal ?? 0) > 0 ? ' ' : ''}
                {(summary.excluded?.internal ?? 0) > 0 && (
                  <>
                    {(summary.excluded?.internal ?? 0)} transfer{(summary.excluded?.internal ?? 0) === 1 ? '' : 's'} between your own
                    wallet, cards and vaults not counted — that money has not left your account.
                  </>
                )}
              </Text>
            </View>
          )}

          {}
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
              {}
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
  monthBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingHorizontal: 6,
    height: 48,
  },
  monthArrow: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  monthArrowDisabled: { opacity: 0.4 },
  monthCentre: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  monthLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 16, letterSpacing: -0.2 },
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
  flowValue: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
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
  netValue: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  section: { gap: 10 },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  catCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, overflow: 'hidden' },
  catRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 14, paddingVertical: 13 },
  catIcon: { width: 32, height: 32, borderRadius: 11, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  catHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  catLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  catTotal: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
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

export default function MoneyScreenRoute() {
  return <MoneyScreen key={useScreenInstance('/money')} />;
}
