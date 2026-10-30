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
import { mmText, Section } from '@/components/moneyManager/Section';
import { api } from '@/lib/api';
import { formatNaira } from '@/lib/formatMoney';
import { toUserMessage } from '@/lib/errors';
import { appAlert } from '@/lib/appDialog';
import {
  BILL_CATEGORY_OPTIONS,
  billStateLabel,
  FREQUENCY_LABEL,
  MM_KEYS,
  payRouteFor,
  shortDate,
  type Bill,
  type Overview,
} from '@/lib/moneyManager';

interface BillForm {
  id?: number;
  name: string;
  category: string;
  amount: string;
  frequency: Bill['frequency'];
  nextDueDate: string;
  remindDays: string;
  isActive: boolean;
}

const REMIND_OPTIONS = [0, 1, 2, 3, 5, 7, 14].map((d) => ({
  value: String(d),
  label: d === 0 ? 'On the day' : `${d} day${d === 1 ? '' : 's'} before`,
}));

/**
 * Bills Manager. Tracking a bill sends a reminder before it is due and counts it in safe-to-spend.
 * "Pay now" opens the screen that already pays that kind of bill, with its own PIN check; a payment
 * that matches the bill marks it paid on its own.
 */
export default function BillsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: MM_KEYS.overview, queryFn: () => api.get<Overview>('/api/money-manager/overview') });
  // The spinner shows only when the customer pulls to refresh, never for the background refetch.
  const manual = useManualRefresh(() => q.refetch());
  const [form, setForm] = useState<BillForm | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const today = formatYmd(lagosToday());
  const maxDate = `${Number(today.slice(0, 4)) + 2}${today.slice(4)}`;

  const refresh = () => qc.invalidateQueries({ queryKey: MM_KEYS.all });

  const save = useMutation({
    mutationFn: (f: BillForm) => {
      const body = { ...f, amount: Number(f.amount), remindDays: Number(f.remindDays) };
      return f.id ? api.put(`/api/money-manager/bills/${f.id}`, body) : api.post('/api/money-manager/bills', body);
    },
    onSuccess: () => {
      setForm(null);
      void refresh();
    },
    onError: (e) => setFormError(toUserMessage(e, 'generic')),
  });

  const paid = useMutation({
    mutationFn: (id: number) => api.post(`/api/money-manager/bills/${id}/paid`, {}),
    onSuccess: () => void refresh(),
    onError: (e) => appAlert('Could not update the bill', toUserMessage(e, 'generic')),
  });

  const remove = useMutation({
    mutationFn: (id: number) => api.delete(`/api/money-manager/bills/${id}`),
    onSuccess: () => void refresh(),
    onError: (e) => appAlert('Could not remove the bill', toUserMessage(e, 'generic')),
  });

  const openNew = () => {
    setFormError(null);
    setForm({ name: '', category: 'rent', amount: '', frequency: 'monthly', nextDueDate: today, remindDays: '2', isActive: true });
  };

  const bills = q.data?.bills ?? [];
  const active = bills.filter((b) => b.isActive);
  const paused = bills.filter((b) => !b.isActive);
  const dueSoonTotal = active.filter((b) => b.state !== 'upcoming').reduce((s, b) => s + b.amount, 0);

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Bills" subtitle="Never miss a due date" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        refreshControl={<RefreshControl refreshing={manual.refreshing} onRefresh={manual.onRefresh} tintColor={colors.primary} />}
      >
        {q.isLoading ? (
          <Skeleton height={220} />
        ) : q.isError ? (
          <ErrorState message={toUserMessage(q.error, 'generic')} onRetry={() => void q.refetch()} />
        ) : bills.length === 0 ? (
          <EmptyState
            icon="calendar"
            title="No bills yet"
            message="Add rent, DStv, school fees or anything you pay regularly. We remind you before each one is due."
            actionLabel="Add a bill"
            onAction={openNew}
          />
        ) : (
          <>
            {dueSoonTotal > 0 ? <Banner tone="warning" message={`${formatNaira(dueSoonTotal)} is due soon across your bills.`} /> : null}
            <Section title="Upcoming" testID="mm-bill-list">
              {active.map((b) => (
                <BillRow
                  key={b.id}
                  bill={b}
                  today={today}
                  onPay={() => router.push(payRouteFor(b.category) as never)}
                  onPaid={() => paid.mutate(b.id)}
                  onEdit={() => {
                    setFormError(null);
                    setForm({ ...b, amount: String(b.amount), remindDays: String(b.remindDays) });
                  }}
                  onDelete={() =>
                    appAlert(`Stop tracking ${b.name}?`, 'No more reminders for this bill.', [
                      { text: 'Keep it', style: 'cancel' },
                      { text: 'Remove', style: 'destructive', onPress: () => remove.mutate(b.id) },
                    ])
                  }
                />
              ))}
            </Section>
            {paused.length ? (
              <Section title="Paused">
                {paused.map((b) => (
                  <TouchableOpacity key={b.id} onPress={() => setForm({ ...b, amount: String(b.amount), remindDays: String(b.remindDays) })} accessibilityRole="button">
                    <Text style={[mmText.body, { color: colors.mutedForeground }]}>{b.name} · {formatNaira(b.amount)}</Text>
                  </TouchableOpacity>
                ))}
              </Section>
            ) : null}
            <Button title="Add a bill" onPress={openNew} testID="mm-add-bill" />
          </>
        )}
      </ScrollView>

      <FormSheet visible={form !== null} title={form?.id ? 'Edit bill' : 'Add a bill'} onClose={() => setForm(null)}>
        {form ? (
          <>
            <FormInput label="Name" value={form.name} onChangeText={(t) => setForm({ ...form, name: t })} placeholder="e.g. House rent" testID="mm-bill-name" />
            <SelectField label="Category" value={form.category} options={BILL_CATEGORY_OPTIONS} onChange={(v) => setForm({ ...form, category: v })} />
            <Text style={[mmText.label, { color: colors.mutedForeground }]}>AMOUNT</Text>
            <CurrencyInput value={form.amount} onChangeValue={(v) => setForm({ ...form, amount: v })} showWords={false} />
            <SelectField
              label="How often"
              value={form.frequency}
              options={(Object.keys(FREQUENCY_LABEL) as Bill['frequency'][]).map((f) => ({ value: f, label: FREQUENCY_LABEL[f] }))}
              onChange={(v) => setForm({ ...form, frequency: v as Bill['frequency'] })}
            />
            <DatePickerField label="Next due" value={form.nextDueDate} onChange={(d) => setForm({ ...form, nextDueDate: d })} min={form.id ? `${Number(today.slice(0, 4)) - 1}${today.slice(4)}` : today} max={maxDate} />
            <SelectField label="Remind me" value={form.remindDays} options={REMIND_OPTIONS} onChange={(v) => setForm({ ...form, remindDays: v })} />
            {form.id ? (
              <Button title={form.isActive ? 'Pause this bill' : 'Resume this bill'} variant="ghost" onPress={() => setForm({ ...form, isActive: !form.isActive })} />
            ) : null}
            {formError ? <Banner tone="error" message={formError} /> : null}
            <Button title="Save bill" loading={save.isPending} onPress={() => save.mutate(form)} testID="mm-save-bill" />
          </>
        ) : null}
      </FormSheet>
    </View>
  );
}

function BillRow({
  bill,
  today,
  onPay,
  onPaid,
  onEdit,
  onDelete,
}: {
  bill: Bill;
  today: string;
  onPay: () => void;
  onPaid: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const colors = useColors();
  const urgent = bill.state === 'overdue' || bill.state === 'due_today';
  return (
    <View style={[styles.bill, { borderColor: colors.border }]} testID={`mm-bill-${bill.id}`}>
      <View style={styles.billTop}>
        <View style={[styles.icon, { backgroundColor: `${urgent ? colors.destructive : colors.primaryFill}1F` }]}>
          <Feather name="calendar" size={18} color={urgent ? colors.destructive : colors.primaryFill} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={[mmText.strong, { color: colors.foreground }]} numberOfLines={1}>{bill.name}</Text>
          <Text style={[mmText.muted, { color: urgent ? colors.destructive : colors.mutedForeground }]}>
            {billStateLabel(bill, today)} · {shortDate(bill.nextDueDate)} · {FREQUENCY_LABEL[bill.frequency]}
          </Text>
        </View>
        <Text style={[mmText.strong, { color: colors.foreground }]}>{formatNaira(bill.amount)}</Text>
      </View>
      <View style={styles.actions}>
        <TouchableOpacity onPress={onPay} style={styles.action} accessibilityRole="button" testID={`mm-bill-${bill.id}-pay`}>
          <Text style={[mmText.body, { color: colors.primary }]}>Pay now</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={onPaid} style={styles.action} accessibilityRole="button" testID={`mm-bill-${bill.id}-paid`}>
          <Text style={[mmText.body, { color: colors.foreground }]}>Mark paid</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={onEdit} style={styles.action} accessibilityLabel="Edit bill">
          <Feather name="edit-2" size={16} color={colors.mutedForeground} />
        </TouchableOpacity>
        <TouchableOpacity onPress={onDelete} style={styles.action} accessibilityLabel="Remove bill">
          <Feather name="trash-2" size={16} color={colors.mutedForeground} />
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: 16, gap: 14 },
  bill: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 12, gap: 10 },
  billTop: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  action: { paddingVertical: 6, paddingHorizontal: 8 },
});
