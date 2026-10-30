import React, { useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { formatYmd, lagosToday } from '@workspace/statement-period';

import { useColors } from '@/hooks/useColors';
import { useManualRefresh } from '@/lib/useManualRefresh';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { CurrencyInput } from '@/components/CurrencyInput';
import { FormInput } from '@/components/FormInput';
import { SelectField } from '@/components/SelectField';
import { DatePickerField } from '@/components/DatePickerField';
import { Banner, EmptyState, ErrorState, Skeleton } from '@/components/StateViews';
import { FormSheet } from '@/components/moneyManager/FormSheet';
import { ProgressTrack } from '@/components/moneyManager/Charts';
import { AmountRow, mmText, Section } from '@/components/moneyManager/Section';
import { api } from '@/lib/api';
import { formatNaira } from '@/lib/formatMoney';
import { toUserMessage } from '@/lib/errors';
import { appAlert } from '@/lib/appDialog';
import { MM_KEYS, shortDate } from '@/lib/moneyManager';

interface GoalRow {
  id: number;
  name: string;
  target: number;
  targetDate: string | null;
  vaultId: number | null;
  achievedAt: string | null;
  saved: number | null;
  share: number | null;
  linkBroken: boolean;
  monthsRemaining: number | null;
  plan: { perMonth: number; fitsCurrentSurplus: boolean | null } | null;
}

interface GoalsResponse {
  goals: GoalRow[];
  monthlySurplus: number | null;
  vaultSavings: Array<{ id: number; name: string; saved: string | number }>;
}

/**
 * Savings goals. A goal is a target and a date; the money itself sits in a Pulse Vault linked to it,
 * which is what makes the progress real. Uses the same goals as Fin (GET /api/fin/goals).
 */
export default function GoalsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['fin', 'goals'], queryFn: () => api.get<GoalsResponse>('/api/fin/goals') });
  // The spinner shows only when the customer pulls to refresh, never for the background refetch.
  const manual = useManualRefresh(() => q.refetch());
  const [form, setForm] = useState<null | { name: string; target: string; targetDate: string; vaultId: string }>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const today = formatYmd(lagosToday());

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['fin', 'goals'] });
    void qc.invalidateQueries({ queryKey: MM_KEYS.all });
  };

  const create = useMutation({
    mutationFn: (f: NonNullable<typeof form>) =>
      api.post('/api/fin/goals', {
        name: f.name,
        target: Number(f.target),
        targetDate: f.targetDate || null,
        vaultId: f.vaultId ? Number(f.vaultId) : null,
      }),
    onSuccess: () => {
      setForm(null);
      refresh();
    },
    onError: (e) => setFormError(toUserMessage(e, 'generic')),
  });

  const remove = useMutation({
    mutationFn: (id: number) => api.delete(`/api/fin/goals/${id}`),
    onSuccess: refresh,
    onError: (e) => appAlert('Could not remove the goal', toUserMessage(e, 'generic')),
  });

  const vaults = q.data?.vaultSavings ?? [];
  const goals = q.data?.goals ?? [];

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Savings goals" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        refreshControl={<RefreshControl refreshing={manual.refreshing} onRefresh={manual.onRefresh} tintColor={colors.primary} />}
      >
        {q.isLoading ? (
          <Skeleton height={200} />
        ) : q.isError ? (
          <ErrorState message={toUserMessage(q.error, 'generic')} onRetry={() => void q.refetch()} />
        ) : goals.length === 0 ? (
          <EmptyState
            icon="target"
            title="No goals yet"
            message="Name what you are saving for, set the amount and a date, and link it to a Vault to watch it grow."
            actionLabel="Create a goal"
            onAction={() => {
              setFormError(null);
              setForm({ name: '', target: '', targetDate: '', vaultId: vaults[0] ? String(vaults[0].id) : '' });
            }}
          />
        ) : (
          <>
            {q.data?.monthlySurplus !== null && q.data?.monthlySurplus !== undefined ? (
              <Text style={[mmText.muted, { color: colors.mutedForeground }]}>
                Last month {formatNaira(Math.max(0, q.data.monthlySurplus))} was left after spending, which is what each plan below is measured against.
              </Text>
            ) : null}
            {goals.map((g) => (
              <Section key={g.id} testID={`mm-goal-${g.id}`}>
                <View style={styles.goalTop}>
                  <Text style={[mmText.strong, { color: colors.foreground, flex: 1 }]}>{g.name}</Text>
                  {g.achievedAt ? <Feather name="check-circle" size={18} color={colors.success} /> : null}
                  <TouchableOpacity
                    onPress={() =>
                      appAlert(`Remove ${g.name}?`, 'The goal goes; any Vault and the money in it stay.', [
                        { text: 'Keep it', style: 'cancel' },
                        { text: 'Remove', style: 'destructive', onPress: () => remove.mutate(g.id) },
                      ])
                    }
                    hitSlop={8}
                    accessibilityLabel={`Remove ${g.name}`}
                  >
                    <Feather name="trash-2" size={16} color={colors.mutedForeground} />
                  </TouchableOpacity>
                </View>
                <AmountRow
                  label={g.saved === null ? 'Not linked to a Vault' : `${formatNaira(g.saved)} saved`}
                  value={formatNaira(g.target)}
                  hint={g.targetDate ? `By ${shortDate(g.targetDate)}${g.monthsRemaining !== null ? ` · ${g.monthsRemaining} months left` : ''}` : undefined}
                />
                <ProgressTrack share={g.share ?? 0} tone={colors.primaryFill} />
                {g.plan ? (
                  <Text style={[mmText.muted, { color: g.plan.fitsCurrentSurplus === false ? colors.warning : colors.mutedForeground }]}>
                    Save {formatNaira(g.plan.perMonth)} a month to get there
                    {g.plan.fitsCurrentSurplus === false ? ', more than was left over last month.' : '.'}
                  </Text>
                ) : null}
                {g.linkBroken ? <Banner tone="warning" message="The Vault linked to this goal was closed." /> : null}
                {g.vaultId && !g.linkBroken ? (
                  <Button title="Add money" variant="outline" size="sm" onPress={() => router.push({ pathname: '/vault-detail', params: { id: String(g.vaultId) } })} />
                ) : null}
              </Section>
            ))}
            <Button
              title="Create a goal"
              onPress={() => {
                setFormError(null);
                setForm({ name: '', target: '', targetDate: '', vaultId: vaults[0] ? String(vaults[0].id) : '' });
              }}
              testID="mm-add-goal"
            />
          </>
        )}
      </ScrollView>

      <FormSheet visible={form !== null} title="New goal" onClose={() => setForm(null)}>
        {form ? (
          <>
            <FormInput label="What are you saving for?" value={form.name} onChangeText={(t) => setForm({ ...form, name: t })} placeholder="e.g. New laptop" />
            <Text style={[mmText.label, { color: colors.mutedForeground }]}>TARGET</Text>
            <CurrencyInput value={form.target} onChangeValue={(v) => setForm({ ...form, target: v })} showWords={false} />
            <DatePickerField label="By (optional)" value={form.targetDate} onChange={(d) => setForm({ ...form, targetDate: d })} min={today} max={`${Number(today.slice(0, 4)) + 10}${today.slice(4)}`} />
            {vaults.length ? (
              <SelectField
                label="Saved in"
                value={form.vaultId}
                options={[...vaults.map((v) => ({ value: String(v.id), label: v.name, hint: `${formatNaira(Number(v.saved))} saved` })), { value: '', label: 'No Vault yet' }]}
                onChange={(v) => setForm({ ...form, vaultId: v })}
              />
            ) : (
              <Text style={[mmText.muted, { color: colors.mutedForeground }]}>
                Open a Vault to hold the money for this goal.{' '}
                <Text style={{ color: colors.primary }} onPress={() => router.push('/vault-create')}>Open a Vault</Text>
              </Text>
            )}
            {formError ? <Banner tone="error" message={formError} /> : null}
            <Button title="Save goal" loading={create.isPending} onPress={() => create.mutate(form)} testID="mm-save-goal" />
          </>
        ) : null}
      </FormSheet>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: 16, gap: 14 },
  goalTop: { flexDirection: 'row', alignItems: 'center', gap: 10 },
});
