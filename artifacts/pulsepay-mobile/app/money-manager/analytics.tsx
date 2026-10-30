import React, { useMemo, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useQuery } from '@tanstack/react-query';

import { useColors } from '@/hooks/useColors';
import { useManualRefresh } from '@/lib/useManualRefresh';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { ErrorState, Skeleton } from '@/components/StateViews';
import { CategoryDonut, FlowBarChart, ProgressTrack } from '@/components/moneyManager/Charts';
import { AmountRow, mmText, Section } from '@/components/moneyManager/Section';
import { api } from '@/lib/api';
import { formatNaira } from '@/lib/formatMoney';
import { toUserMessage } from '@/lib/errors';
import {
  bucketLabel,
  budgetTone,
  MM_KEYS,
  RANGES,
  rangeDates,
  usedShare,
  type Analytics,
  type DrillRow,
  type Overview,
  type RangeId,
} from '@/lib/moneyManager';

/**
 * Spending analytics. Every chart is drawn from GET /api/money-manager/analytics; tapping a bar or a
 * category lists the transactions behind it from GET /api/money-manager/transactions.
 */
export default function AnalyticsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const params = useLocalSearchParams<{ category?: string }>();
  const [range, setRange] = useState<RangeId>('this_month');
  const [bucket, setBucket] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(params.category ?? null);
  const dates = useMemo(() => rangeDates(range), [range]);

  const q = useQuery({
    queryKey: MM_KEYS.analytics(dates.from, dates.to),
    queryFn: () => api.get<Analytics>(`/api/money-manager/analytics?from=${dates.from}&to=${dates.to}`),
  });
  // The spinner shows only when the customer pulls to refresh, never for the background refetch.
  const manual = useManualRefresh(() => q.refetch());
  const overview = useQuery({ queryKey: MM_KEYS.overview, queryFn: () => api.get<Overview>('/api/money-manager/overview') });
  const drillOn = bucket !== null || category !== null;
  const drill = useQuery({
    queryKey: MM_KEYS.drill(dates.from, dates.to, category, bucket),
    enabled: drillOn,
    queryFn: () =>
      api.get<{ transactions: DrillRow[] }>(
        `/api/money-manager/transactions?from=${dates.from}&to=${dates.to}` +
          (category ? `&category=${encodeURIComponent(category)}` : '') +
          (bucket ? `&bucket=${bucket}` : ''),
      ),
  });

  const a = q.data;
  const selectedLabel = [
    bucket ? bucketLabel(bucket) : null,
    category ? (a?.categories.find((c) => c.key === category)?.label ?? a?.customCategories.find((c) => `custom:${c.id}` === category)?.name ?? 'Category') : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Spending analytics" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        refreshControl={<RefreshControl refreshing={manual.refreshing} onRefresh={manual.onRefresh} tintColor={colors.primary} />}
      >
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
          {RANGES.map((r) => {
            const active = r.id === range;
            return (
              <TouchableOpacity
                key={r.id}
                onPress={() => {
                  setRange(r.id);
                  setBucket(null);
                }}
                style={[styles.chip, { borderColor: active ? colors.primary : colors.border, backgroundColor: active ? `${colors.primary}14` : 'transparent' }]}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                testID={`mm-range-${r.id}`}
              >
                <Text style={[mmText.body, { color: active ? colors.primary : colors.mutedForeground }]}>{r.label}</Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>

        {q.isLoading ? (
          <View style={{ gap: 14 }}>
            <Skeleton height={240} />
            <Skeleton height={200} />
          </View>
        ) : q.isError || !a ? (
          <ErrorState message={toUserMessage(q.error, 'generic')} onRetry={() => void q.refetch()} />
        ) : (
          <>
            <Section title="Cash flow" testID="mm-cashflow">
              <View style={styles.totals}>
                <Total label="In" value={a.totals.moneyIn} tone={colors.credit} />
                <Total label="Out" value={a.totals.moneyOut} tone={colors.foreground} />
                <Total label="Net" value={a.totals.net} tone={a.totals.net >= 0 ? colors.credit : colors.destructive} />
              </View>
              {a.totals.transactionCount === 0 ? (
                <Text style={[mmText.muted, { color: colors.mutedForeground }]}>No money in or out in this period.</Text>
              ) : (
                <FlowBarChart points={a.series} selected={bucket} onSelect={setBucket} />
              )}
            </Section>

            <Section title="Where it went" testID="mm-categories">
              {a.categories.length === 0 ? (
                <Text style={[mmText.muted, { color: colors.mutedForeground }]}>No spending in this period.</Text>
              ) : (
                <CategoryDonut categories={a.categories} selected={category} onSelect={setCategory} />
              )}
              {a.customCategories.filter((c) => c.count > 0).map((c) => (
                <TouchableOpacity key={c.id} onPress={() => setCategory(`custom:${c.id}`)} accessibilityRole="button">
                  <AmountRow label={c.name} value={formatNaira(c.spent)} hint={`${c.count} payment${c.count === 1 ? '' : 's'} · your category`} />
                </TouchableOpacity>
              ))}
            </Section>

            {drillOn ? (
              <Section title={selectedLabel || 'Transactions'} actionLabel="Clear" onAction={() => { setBucket(null); setCategory(null); }} testID="mm-drill">
                {drill.isLoading ? (
                  <Skeleton height={120} />
                ) : drill.isError ? (
                  <ErrorState message={toUserMessage(drill.error, 'generic')} onRetry={() => void drill.refetch()} />
                ) : (drill.data?.transactions ?? []).length === 0 ? (
                  <Text style={[mmText.muted, { color: colors.mutedForeground }]}>No transactions here.</Text>
                ) : (
                  drill.data!.transactions.map((t) => (
                    <TouchableOpacity
                      key={t.id}
                      onPress={() => router.push({ pathname: '/transaction-detail', params: { id: String(t.id) } })}
                      accessibilityRole="button"
                    >
                      <AmountRow
                        label={t.payee || t.description || t.label}
                        hint={`${new Date(t.date).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' })} · ${t.label}`}
                        value={`${t.direction === 'in' ? '+' : '−'}${formatNaira(t.amount)}`}
                        tone={t.direction === 'in' ? colors.credit : colors.foreground}
                      />
                    </TouchableOpacity>
                  ))
                )}
              </Section>
            ) : null}

            {(overview.data?.budgets ?? []).length ? (
              <Section title="Budget vs actual, this month" testID="mm-budget-vs-actual">
                {overview.data!.budgets.map((b) => (
                  <View key={b.key} style={{ gap: 6 }}>
                    <AmountRow label={b.label} value={`${formatNaira(b.spent)} / ${formatNaira(b.limit)}`} tone={b.state === 'over' ? colors.destructive : undefined} />
                    <ProgressTrack share={usedShare(b.spent, b.limit)} tone={colors[budgetTone(b.state)]} />
                  </View>
                ))}
              </Section>
            ) : null}

            {a.topPayees.length ? (
              <Section title="Who you paid most">
                {a.topPayees.map((p) => (
                  <AmountRow key={p.name} label={p.name} value={formatNaira(p.total)} hint={`${p.count} payment${p.count === 1 ? '' : 's'}`} />
                ))}
              </Section>
            ) : null}
          </>
        )}
      </ScrollView>
    </View>
  );
}

function Total({ label, value, tone }: { label: string; value: number; tone: string }) {
  const colors = useColors();
  return (
    <View style={{ flex: 1 }}>
      <Text style={[mmText.label, { color: colors.mutedForeground }]}>{label.toUpperCase()}</Text>
      <Text style={[mmText.strong, { color: tone }]} numberOfLines={1} adjustsFontSizeToFit>
        {value < 0 ? '−' : ''}
        {formatNaira(Math.abs(value))}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: 16, gap: 14 },
  chips: { gap: 8 },
  chip: { borderWidth: 1, borderRadius: 20, paddingVertical: 8, paddingHorizontal: 14 },
  totals: { flexDirection: 'row', gap: 10 },
});
