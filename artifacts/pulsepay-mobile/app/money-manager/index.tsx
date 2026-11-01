import React from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { formatYmd, lagosToday } from '@workspace/statement-period';

import { useColors } from '@/hooks/useColors';
import { useManualRefresh } from '@/lib/useManualRefresh';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { Banner, ErrorState, Skeleton } from '@/components/StateViews';
import { ProgressTrack } from '@/components/moneyManager/Charts';
import { AmountRow, mmText, Section } from '@/components/moneyManager/Section';
import { api } from '@/lib/api';
import { formatNaira } from '@/lib/formatMoney';
import { toUserMessage } from '@/lib/errors';
import {
  billStateLabel,
  budgetTone,
  canConfirmSalary,
  MM_KEYS,
  ordinal,
  SALARY_STATUS_LABEL,
  shortDate,
  usedShare,
  type Overview,
} from '@/lib/moneyManager';

/**
 * Money Manager home: what is safe to spend, the salary plan, budgets, bills, goals and insights,
 * all from GET /api/money-manager/overview.
 */
export default function MoneyManagerScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const q = useQuery({
    queryKey: MM_KEYS.overview,
    queryFn: () => api.get<Overview>('/api/money-manager/overview'),
  });
  // The spinner shows only when the customer pulls to refresh, never for the background refetch.
  const manual = useManualRefresh(() => q.refetch());
  const today = formatYmd(lagosToday());
  const o = q.data;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Money Manager" subtitle="Plan, track and grow your money" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        refreshControl={<RefreshControl refreshing={manual.refreshing} onRefresh={manual.onRefresh} tintColor={colors.primary} />}
      >
        {q.isLoading ? (
          <View style={{ gap: 14 }} testID="mm-loading">
            <Skeleton height={150} />
            <Skeleton height={120} />
            <Skeleton height={160} />
          </View>
        ) : q.isError || !o ? (
          <ErrorState message={toUserMessage(q.error, 'generic')} onRetry={() => void q.refetch()} />
        ) : (
          <>
            <SafeToSpendCard o={o} />

            <Section title={o.month.label} actionLabel="Analytics" onAction={() => router.push('/money-manager/analytics')} testID="mm-month">
              <View style={styles.flowRow}>
                <Flow label="Money in" value={o.month.moneyIn} tone={colors.credit} icon="arrow-down-left" />
                <Flow label="Money out" value={o.month.moneyOut} tone={colors.foreground} icon="arrow-up-right" />
              </View>
              <Text style={[mmText.muted, { color: colors.mutedForeground }]}>
                {o.month.lastMonthOut > 0
                  ? `${o.month.lastMonthLabel.split(' ')[0]} you spent ${formatNaira(o.month.lastMonthOut)} in total.`
                  : 'Your spending this month, as it happens.'}
              </Text>
              {o.month.topCategories.map((c) => (
                <View key={c.key} style={{ gap: 6 }}>
                  <AmountRow label={c.label} value={formatNaira(c.total)} />
                  <ProgressTrack share={o.month.moneyOut > 0 ? c.total / o.month.moneyOut : 0} tone={colors.primaryFill} />
                </View>
              ))}
            </Section>

            <SalaryCard o={o} />

            <Section title="My budget" actionLabel={o.budgets.length ? 'Manage' : undefined} onAction={() => router.push('/money-manager/budgets')} testID="mm-budgets">
              {o.budgets.length === 0 ? (
                <EmptyLine text="Set a monthly limit for transfers, data, food or any category of your own." action="Create a budget" onPress={() => router.push('/money-manager/budgets')} />
              ) : (
                o.budgets.slice(0, 4).map((b) => {
                  const tone = colors[budgetTone(b.state)];
                  return (
                    <View key={b.key} style={{ gap: 6 }}>
                      <AmountRow
                        label={b.label}
                        value={`${formatNaira(b.spent)} / ${formatNaira(b.limit)}`}
                        tone={b.state === 'over' ? colors.destructive : undefined}
                        hint={b.state === 'over' ? `${formatNaira(b.spent - b.limit)} over` : `${formatNaira(Math.max(0, b.limit - b.spent))} left`}
                      />
                      <ProgressTrack share={usedShare(b.spent, b.limit)} tone={tone} />
                    </View>
                  );
                })
              )}
            </Section>

            <Section title="Bills" actionLabel={o.bills.length ? 'All bills' : undefined} onAction={() => router.push('/money-manager/bills')} testID="mm-bills">
              {o.bills.filter((b) => b.isActive).length === 0 ? (
                <EmptyLine text="Track rent, DStv, school fees and more. We remind you before each one is due." action="Add a bill" onPress={() => router.push('/money-manager/bills')} />
              ) : (
                o.bills
                  .filter((b) => b.isActive)
                  .slice(0, 3)
                  .map((b) => (
                    <AmountRow
                      key={b.id}
                      label={b.name}
                      value={formatNaira(b.amount)}
                      hint={`${billStateLabel(b, today)} · ${shortDate(b.nextDueDate)}`}
                      tone={b.state === 'overdue' ? colors.destructive : undefined}
                    />
                  ))
              )}
            </Section>

            <Section title="Savings goals" actionLabel="Goals" onAction={() => router.push('/money-manager/goals')} testID="mm-goals">
              {o.goals.length === 0 && o.vaults.length === 0 ? (
                <EmptyLine text="Set a target and save towards it in a Pulse Vault." action="Start a goal" onPress={() => router.push('/money-manager/goals')} />
              ) : (
                (o.goals.length ? o.goals.slice(0, 3) : o.vaults.slice(0, 3).map((v) => ({ id: v.id, name: v.name, target: v.target, saved: v.saved, share: v.target > 0 ? v.saved / v.target : 0, targetDate: null }))).map((g) => (
                  <View key={g.id} style={{ gap: 6 }}>
                    <AmountRow label={g.name} value={`${formatNaira(g.saved ?? 0)} / ${formatNaira(g.target)}`} hint={g.targetDate ? `By ${shortDate(g.targetDate)}` : undefined} />
                    <ProgressTrack share={g.share ?? 0} tone={colors.primaryFill} />
                  </View>
                ))
              )}
            </Section>

            <Section title="Insights" testID="mm-insights">
              {o.insights.length === 0 ? (
                <Text style={[mmText.muted, { color: colors.mutedForeground }]}>
                  Nothing stands out yet. As your history grows we point out patterns, overspending and chances to save.
                </Text>
              ) : (
                o.insights.map((i, idx) => (
                  <TouchableOpacity
                    key={`${i.kind}-${idx}`}
                    disabled={!i.category}
                    onPress={() => router.push({ pathname: '/money-manager/analytics', params: { category: i.category } })}
                    style={[styles.insight, { backgroundColor: colors.secondary }]}
                    accessibilityRole={i.category ? 'button' : undefined}
                  >
                    <Feather name={insightIcon(i.kind)} size={18} color={i.kind === 'over_budget' || i.kind === 'unusual_expense' ? colors.destructive : colors.primary} />
                    <View style={{ flex: 1 }}>
                      <Text style={[mmText.strong, { color: colors.foreground, fontSize: 14 }]}>{i.title}</Text>
                      <Text style={[mmText.muted, { color: colors.mutedForeground }]}>{i.body}</Text>
                    </View>
                  </TouchableOpacity>
                ))
              )}
            </Section>

            <TouchableOpacity onPress={() => router.push('/(tabs)/fin')} style={[styles.fin, { borderColor: colors.border }]} accessibilityRole="button" testID="mm-ask-fin">
              <Feather name="message-circle" size={18} color={colors.primary} />
              <Text style={[mmText.body, { color: colors.foreground, flex: 1 }]}>Ask Fin about your money</Text>
              <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
            </TouchableOpacity>
          </>
        )}
      </ScrollView>
    </View>
  );
}

function SafeToSpendCard({ o }: { o: Overview }) {
  const colors = useColors();
  const s = o.safeToSpend;
  return (
    <View style={[styles.hero, { backgroundColor: colors.primaryFill }]} testID="mm-safe-to-spend">
      <Text style={styles.heroLabel}>Safe to spend</Text>
      <Text style={styles.heroAmount}>{formatNaira(s.safeToSpend)}</Text>
      <Text style={styles.heroSub}>
        About {formatNaira(s.perDay)} a day until {s.windowEndsAtPayday ? `payday, ${shortDate(s.windowEnds)}` : shortDate(s.windowEnds)}
      </Text>
      <View style={styles.reserved}>
        <Reserved label="Bills" value={s.reserved.bills + s.reserved.subscriptions} />
        <Reserved label="Savings" value={s.reserved.savings} />
        <Reserved label="Kept aside" value={s.reserved.setAside} />
      </View>
      {s.shortfall > 0 ? (
        <Banner tone="warning" message={`What is due before payday is ${formatNaira(s.shortfall)} more than your balance.`} />
      ) : null}
    </View>
  );
}

function Reserved({ label, value }: { label: string; value: number }) {
  return (
    <View style={{ flex: 1 }}>
      <Text style={styles.reservedLabel}>{label}</Text>
      <Text style={styles.reservedValue}>{formatNaira(value)}</Text>
    </View>
  );
}

function SalaryCard({ o }: { o: Overview }) {
  const colors = useColors();
  const plan = o.salary.plan;
  const latest = o.salary.events[0];
  const candidate = o.salary.candidates[0];
  return (
    <Section title="Smart salary" actionLabel={plan ? 'Edit plan' : undefined} onAction={() => router.push('/money-manager/salary')} testID="mm-salary">
      {plan ? (
        <>
          <AmountRow
            label={`Next payday ${o.salary.nextPayday ? shortDate(o.salary.nextPayday) : ''}`}
            value={formatNaira(plan.expectedAmount)}
            hint={plan.autoAllocate ? 'Splits automatically when it arrives' : 'You confirm each split'}
          />
          {(o.salary.preview?.splits ?? []).map((s) => (
            <AmountRow key={s.ruleId} label={s.label} value={formatNaira(s.amount)} hint={s.destination === 'vault' ? 'Into a Vault' : 'Kept aside'} />
          ))}
          {o.salary.preview ? <AmountRow label="Left to spend" value={formatNaira(o.salary.preview.remaining)} /> : null}
          {latest && canConfirmSalary(latest) ? (
            <Button title={`Split ${formatNaira(latest.amount)} now`} onPress={() => router.push('/money-manager/salary')} testID="mm-salary-split-now" />
          ) : latest ? (
            <Text style={[mmText.muted, { color: colors.mutedForeground }]}>
              Last salary {formatNaira(latest.amount)} on {shortDate(latest.receivedAt.slice(0, 10))}: {SALARY_STATUS_LABEL[latest.status].toLowerCase()}.
            </Text>
          ) : null}
        </>
      ) : (
        <>
          <Text style={[mmText.muted, { color: colors.mutedForeground }]}>
            {candidate
              ? `It looks like ${candidate.payerName} pays you about ${formatNaira(candidate.typicalAmount)} around the ${candidate.typicalDay}${ordinal(candidate.typicalDay)}. Plan how it is split when it lands.`
              : 'Tell us when your salary comes and how to split it: some into savings, some kept aside for rent, the rest to spend.'}
          </Text>
          <Button title="Plan my salary" onPress={() => router.push('/money-manager/salary')} testID="mm-salary-start" />
        </>
      )}
    </Section>
  );
}

function Flow({ label, value, tone, icon }: { label: string; value: number; tone: string; icon: keyof typeof Feather.glyphMap }) {
  const colors = useColors();
  return (
    <View style={[styles.flow, { backgroundColor: colors.secondary }]}>
      <Feather name={icon} size={16} color={tone} />
      <Text style={[mmText.label, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={[mmText.strong, { color: tone }]}>{formatNaira(value)}</Text>
    </View>
  );
}

function EmptyLine({ text, action, onPress }: { text: string; action: string; onPress: () => void }) {
  const colors = useColors();
  return (
    <View style={{ gap: 10 }}>
      <Text style={[mmText.muted, { color: colors.mutedForeground }]}>{text}</Text>
      <Button title={action} variant="outline" size="sm" onPress={onPress} />
    </View>
  );
}

function insightIcon(kind: Overview['insights'][number]['kind']): keyof typeof Feather.glyphMap {
  switch (kind) {
    case 'over_budget':
    case 'near_budget':
      return 'alert-circle';
    case 'unusual_expense':
      return 'zap';
    case 'category_up':
      return 'trending-up';
    case 'fees':
      return 'percent';
    case 'save_opportunity':
      return 'target';
  }
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: 16, gap: 14 },
  hero: { borderRadius: 20, padding: 20, gap: 6 },
  heroLabel: { color: 'rgba(255,255,255,0.85)', fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  heroAmount: { color: '#FFFFFF', fontFamily: 'PlusJakartaSans_800ExtraBold', fontSize: 32 },
  heroSub: { color: 'rgba(255,255,255,0.9)', fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  reserved: { flexDirection: 'row', marginTop: 12, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'rgba(255,255,255,0.35)' },
  reservedLabel: { color: 'rgba(255,255,255,0.8)', fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11 },
  reservedValue: { color: '#FFFFFF', fontFamily: 'PlusJakartaSans_700Bold', fontSize: 13, marginTop: 2 },
  flowRow: { flexDirection: 'row', gap: 10 },
  flow: { flex: 1, borderRadius: 12, padding: 12, gap: 4 },
  insight: { flexDirection: 'row', gap: 12, padding: 12, borderRadius: 12, alignItems: 'flex-start' },
  fin: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 16, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth },
});
