import React, { useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { useManualRefresh } from '@/lib/useManualRefresh';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { CurrencyInput } from '@/components/CurrencyInput';
import { FormInput } from '@/components/FormInput';
import { SelectField } from '@/components/SelectField';
import { Banner, ErrorState, Skeleton } from '@/components/StateViews';
import { ProgressTrack } from '@/components/moneyManager/Charts';
import { AmountRow, mmText, Section } from '@/components/moneyManager/Section';
import { FormSheet } from '@/components/moneyManager/FormSheet';
import { api } from '@/lib/api';
import { formatNaira } from '@/lib/formatMoney';
import { toUserMessage } from '@/lib/errors';
import { appAlert } from '@/lib/appDialog';
import { budgetTone, MM_KEYS, usedShare, type CustomCategory, type Overview } from '@/lib/moneyManager';

interface FinBudgets {
  categories: Array<{ key: string; label: string }>;
  suggestions: Array<{ category: string; label: string; suggested: number; observedMonthlyAverage: number }>;
}

/**
 * My Budget: monthly limits on PulsePay's spending categories (stored with Fin's budgets, so Fin and
 * this screen always agree), plus categories of the customer's own, matched on payee or narration.
 */
export default function BudgetsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const overview = useQuery({ queryKey: MM_KEYS.overview, queryFn: () => api.get<Overview>('/api/money-manager/overview') });
  // The spinner shows only when the customer pulls to refresh, never for the background refetch.
  const manual = useManualRefresh(() => overview.refetch());
  const fin = useQuery({ queryKey: ['fin', 'budgets'], queryFn: () => api.get<FinBudgets>('/api/fin/budgets') });

  const [budgetOpen, setBudgetOpen] = useState<null | { category: string; limit: string }>(null);
  const [categoryOpen, setCategoryOpen] = useState<null | { id?: number; name: string; terms: string; limit: string }>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: MM_KEYS.all });
    void qc.invalidateQueries({ queryKey: ['fin', 'budgets'] });
  };

  const saveBudget = useMutation({
    mutationFn: (b: { category: string; limit: number }) => api.put(`/api/fin/budgets/${encodeURIComponent(b.category)}`, { limit: b.limit }),
    onSuccess: () => {
      setBudgetOpen(null);
      refresh();
    },
    onError: (e) => setFormError(toUserMessage(e, 'generic')),
  });

  const removeBudget = useMutation({
    mutationFn: (category: string) => api.delete(`/api/fin/budgets/${encodeURIComponent(category)}`),
    onSuccess: refresh,
    onError: (e) => appAlert('Could not remove the budget', toUserMessage(e, 'generic')),
  });

  const saveCategory = useMutation({
    mutationFn: (c: { id?: number; name: string; matchTerms: string; monthlyLimit: number | null }) =>
      c.id ? api.put(`/api/money-manager/categories/${c.id}`, c) : api.post('/api/money-manager/categories', c),
    onSuccess: () => {
      setCategoryOpen(null);
      refresh();
    },
    onError: (e) => setFormError(toUserMessage(e, 'generic')),
  });

  const removeCategory = useMutation({
    mutationFn: (id: number) => api.delete(`/api/money-manager/categories/${id}`),
    onSuccess: refresh,
    onError: (e) => appAlert('Could not remove the category', toUserMessage(e, 'generic')),
  });

  const o = overview.data;
  const builtIn = (o?.budgets ?? []).filter((b) => !b.key.startsWith('custom:'));
  const custom = o?.customCategories ?? [];
  const unused = (fin.data?.categories ?? []).filter((c) => !builtIn.some((b) => b.key === c.key));

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="My budget" subtitle="Monthly limits, tracked as you spend" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        refreshControl={<RefreshControl refreshing={manual.refreshing} onRefresh={manual.onRefresh} tintColor={colors.primary} />}
      >
        {overview.isLoading ? (
          <Skeleton height={200} />
        ) : overview.isError || !o ? (
          <ErrorState message={toUserMessage(overview.error, 'generic')} onRetry={() => void overview.refetch()} />
        ) : (
          <>
            <Section title="Spending limits" testID="mm-budget-list">
              {builtIn.length === 0 ? (
                <Text style={[mmText.muted, { color: colors.mutedForeground }]}>No limits yet. Add one for the categories you want to keep an eye on.</Text>
              ) : (
                builtIn.map((b) => (
                  <View key={b.key} style={{ gap: 6 }}>
                    <View style={styles.rowTop}>
                      <View style={{ flex: 1 }}>
                        <AmountRow
                          label={b.label}
                          value={`${formatNaira(b.spent)} of ${formatNaira(b.limit)}`}
                          hint={b.state === 'over' ? `${formatNaira(b.spent - b.limit)} over this month` : `${formatNaira(b.limit - b.spent)} left this month`}
                          tone={b.state === 'over' ? colors.destructive : undefined}
                        />
                      </View>
                      <RowMenu
                        onEdit={() => {
                          setFormError(null);
                          setBudgetOpen({ category: b.key, limit: String(b.limit) });
                        }}
                        onDelete={() =>
                          appAlert(`Remove the ${b.label} budget?`, 'Your spending is still tracked; only the limit goes.', [
                            { text: 'Keep it', style: 'cancel' },
                            { text: 'Remove', style: 'destructive', onPress: () => removeBudget.mutate(b.key) },
                          ])
                        }
                      />
                    </View>
                    <ProgressTrack share={usedShare(b.spent, b.limit)} tone={colors[budgetTone(b.state)]} />
                  </View>
                ))
              )}
              {unused.length ? (
                <Button
                  title="Add a limit"
                  variant="outline"
                  size="sm"
                  onPress={() => {
                    setFormError(null);
                    setBudgetOpen({ category: unused[0]!.key, limit: '' });
                  }}
                  testID="mm-add-budget"
                />
              ) : null}
            </Section>

            {(fin.data?.suggestions ?? []).length ? (
              <Section title="Suggested from your spending">
                {fin.data!.suggestions.slice(0, 3).map((s) => (
                  <TouchableOpacity key={s.category} onPress={() => saveBudget.mutate({ category: s.category, limit: s.suggested })} style={styles.suggestion} accessibilityRole="button">
                    <View style={{ flex: 1 }}>
                      <Text style={[mmText.body, { color: colors.foreground }]}>{s.label}: {formatNaira(s.suggested)} a month</Text>
                      <Text style={[mmText.muted, { color: colors.mutedForeground }]}>You average {formatNaira(s.observedMonthlyAverage)}</Text>
                    </View>
                    <Feather name="plus-circle" size={20} color={colors.primary} />
                  </TouchableOpacity>
                ))}
              </Section>
            ) : null}

            <Section title="Your own categories" testID="mm-custom-categories">
              <Text style={[mmText.muted, { color: colors.mutedForeground }]}>
                Group spending your way. "Food" could match Shoprite, Chicken Republic and your caterer's name.
              </Text>
              {custom.map((c: CustomCategory) => (
                <View key={c.id} style={{ gap: 6 }}>
                  <View style={styles.rowTop}>
                    <View style={{ flex: 1 }}>
                      <AmountRow
                        label={c.name}
                        value={c.monthlyLimit ? `${formatNaira(c.spent ?? 0)} of ${formatNaira(c.monthlyLimit)}` : formatNaira(c.spent ?? 0)}
                        hint={`Matches ${c.matchTerms.join(', ')}`}
                      />
                    </View>
                    <RowMenu
                      onEdit={() => {
                        setFormError(null);
                        setCategoryOpen({ id: c.id, name: c.name, terms: c.matchTerms.join(', '), limit: c.monthlyLimit ? String(c.monthlyLimit) : '' });
                      }}
                      onDelete={() =>
                        appAlert(`Remove ${c.name}?`, 'Your transactions are not affected.', [
                          { text: 'Keep it', style: 'cancel' },
                          { text: 'Remove', style: 'destructive', onPress: () => removeCategory.mutate(c.id) },
                        ])
                      }
                    />
                  </View>
                  {c.monthlyLimit ? (
                    <ProgressTrack share={usedShare(c.spent ?? 0, c.monthlyLimit)} tone={(c.spent ?? 0) > c.monthlyLimit ? colors.destructive : colors.primaryFill} />
                  ) : null}
                </View>
              ))}
              <Button
                title="New category"
                variant="outline"
                size="sm"
                onPress={() => {
                  setFormError(null);
                  setCategoryOpen({ name: '', terms: '', limit: '' });
                }}
                testID="mm-add-category"
              />
            </Section>
          </>
        )}
      </ScrollView>

      <FormSheet visible={budgetOpen !== null} title="Monthly limit" onClose={() => setBudgetOpen(null)}>
        {budgetOpen ? (
          <>
            <SelectField
              label="Category"
              value={budgetOpen.category}
              options={(fin.data?.categories ?? []).map((c) => ({ value: c.key, label: c.label }))}
              onChange={(v) => setBudgetOpen({ ...budgetOpen, category: v })}
            />
            <CurrencyInput value={budgetOpen.limit} onChangeValue={(v) => setBudgetOpen({ ...budgetOpen, limit: v })} showWords={false} />
            {formError ? <Banner tone="error" message={formError} /> : null}
            <Button
              title="Save limit"
              loading={saveBudget.isPending}
              onPress={() => saveBudget.mutate({ category: budgetOpen.category, limit: Number(budgetOpen.limit) })}
              testID="mm-save-budget"
            />
          </>
        ) : null}
      </FormSheet>

      <FormSheet visible={categoryOpen !== null} title={categoryOpen?.id ? 'Edit category' : 'New category'} onClose={() => setCategoryOpen(null)}>
        {categoryOpen ? (
          <>
            <FormInput label="Name" value={categoryOpen.name} onChangeText={(t) => setCategoryOpen({ ...categoryOpen, name: t })} placeholder="e.g. Food" />
            <FormInput
              label="Match these words"
              value={categoryOpen.terms}
              onChangeText={(t) => setCategoryOpen({ ...categoryOpen, terms: t })}
              placeholder="e.g. shoprite, chicken republic"
              help="Separate with commas. We look for them in who you paid and the narration."
              autoCapitalize="none"
            />
            <Text style={[mmText.label, { color: colors.mutedForeground }]}>MONTHLY BUDGET (OPTIONAL)</Text>
            <CurrencyInput value={categoryOpen.limit} onChangeValue={(v) => setCategoryOpen({ ...categoryOpen, limit: v })} showWords={false} />
            {formError ? <Banner tone="error" message={formError} /> : null}
            <Button
              title="Save category"
              loading={saveCategory.isPending}
              onPress={() =>
                saveCategory.mutate({
                  id: categoryOpen.id,
                  name: categoryOpen.name,
                  matchTerms: categoryOpen.terms,
                  monthlyLimit: categoryOpen.limit ? Number(categoryOpen.limit) : null,
                })
              }
              testID="mm-save-category"
            />
          </>
        ) : null}
      </FormSheet>
    </View>
  );
}

function RowMenu({ onEdit, onDelete }: { onEdit: () => void; onDelete: () => void }) {
  const colors = useColors();
  return (
    <View style={styles.menu}>
      <TouchableOpacity onPress={onEdit} hitSlop={8} accessibilityLabel="Edit">
        <Feather name="edit-2" size={16} color={colors.mutedForeground} />
      </TouchableOpacity>
      <TouchableOpacity onPress={onDelete} hitSlop={8} accessibilityLabel="Remove">
        <Feather name="trash-2" size={16} color={colors.mutedForeground} />
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: 16, gap: 14 },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  menu: { flexDirection: 'row', gap: 14, paddingLeft: 4 },
  suggestion: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 4 },
});
