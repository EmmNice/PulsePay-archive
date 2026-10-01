import React from 'react';
import { StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { CurrencyInput } from '@/components/CurrencyInput';
import { DateField } from '@/components/DateField';
import { SelectField } from '@/components/SelectField';
import { formatReadableDate } from '@/lib/displayFormatters';
import {
  cadenceSentence,
  ordinal,
  timeLabel,
  toDateInput,
  WEEKDAYS,
  type AutoFundDraft,
  type AutoFundFrequency,
} from '@/lib/autoFundLogic';

export function VaultAutoFundForm({
  draft,
  onChange,
  maxMonthlyDay,
  disabled,
  error,
}: {
  draft: AutoFundDraft;
  onChange: (next: AutoFundDraft) => void;
  maxMonthlyDay: number;
  disabled?: boolean;
  error?: string;
}) {
  const colors = useColors();

  const set = (patch: Partial<AutoFundDraft>) => onChange({ ...draft, ...patch });

  const setFrequency = (frequency: AutoFundFrequency) => {
    if (frequency === 'daily') return set({ frequency, executionDay: null });
    if (frequency === 'weekly') return set({ frequency, executionDay: 1 });
    return set({ frequency, executionDay: 1 });
  };

  const chip = (selected: boolean) => [
    styles.chip,
    {
      backgroundColor: selected ? colors.primary : colors.card,
      borderColor: selected ? colors.primary : colors.border,
    },
  ];
  const chipText = (selected: boolean) => [
    styles.chipText,
    { color: selected ? colors.primaryForeground : colors.foreground },
  ];

  return (
    <View style={styles.wrap}>
      <View style={styles.field}>
        <Text style={[styles.label, { color: colors.mutedForeground }]}>
          How much, each time (₦)
        </Text>
        <CurrencyInput
          value={draft.amount}
          onChangeValue={(amount) => set({ amount })}
          placeholder="0.00"
          editable={!disabled}
          testID="autofund-amount"
        />
      </View>

      <View style={styles.field}>
        <Text style={[styles.label, { color: colors.mutedForeground }]}>How often</Text>
        {/* One segmented control rather than three separate buttons. */}
        <View
          style={[styles.segment, { backgroundColor: colors.card, borderColor: colors.border }]}
          accessibilityRole="tablist"
        >
          {(['daily', 'weekly', 'monthly'] as const).map((f) => {
            const on = draft.frequency === f;
            return (
              <TouchableOpacity
                key={f}
                onPress={() => setFrequency(f)}
                disabled={disabled}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                style={[styles.segmentItem, on && { backgroundColor: colors.primary }]}
                testID={`autofund-frequency-${f}`}
              >
                <Text style={chipText(on)}>{f === 'daily' ? 'Daily' : f === 'weekly' ? 'Weekly' : 'Monthly'}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      {draft.frequency === 'weekly' ? (
        <View style={styles.field}>
          <Text style={[styles.label, { color: colors.mutedForeground }]}>Which day</Text>
          {/* Seven equal slots, always one row. */}
          <View style={styles.weekRow}>
            {WEEKDAYS.map((d) => (
              <TouchableOpacity
                key={d.value}
                onPress={() => set({ executionDay: d.value })}
                disabled={disabled}
                accessibilityRole="button"
                accessibilityLabel={d.long}
                accessibilityState={{ selected: draft.executionDay === d.value }}
                style={[...chip(draft.executionDay === d.value), styles.weekChip]}
                testID={`autofund-weekday-${d.value}`}
              >
                <Text style={chipText(draft.executionDay === d.value)}>{d.short}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
      ) : null}

      {/*
        Day and time as two compact pickers, side by side, instead of a 28-button grid and a row of
        24 hours that scrolled the chosen time out of sight. Each opens a list on the current choice.
      */}
      <View style={styles.pickerRow}>
        {draft.frequency === 'monthly' ? (
          <View style={styles.pickerCell}>
            <SelectField
              label="Day of the month"
              value={String(draft.executionDay ?? 1)}
              disabled={disabled}
              onChange={(v) => set({ executionDay: Number(v) })}
              options={Array.from({ length: maxMonthlyDay }, (_, i) => i + 1).map((d) => ({
                value: String(d),
                label: ordinal(d),
              }))}
            />
          </View>
        ) : null}
        <View style={styles.pickerCell}>
          <SelectField
            label="Time"
            value={String(draft.executionHour)}
            disabled={disabled}
            onChange={(v) => set({ executionHour: Number(v) })}
            options={Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: timeLabel(h) }))}
          />
        </View>
      </View>
      {draft.frequency === 'monthly' ? (
        <Text style={[styles.hint, { color: colors.mutedForeground, marginTop: -10 }]}>
          Up to the {ordinal(maxMonthlyDay)}, so the date exists in every month.
        </Text>
      ) : null}

      <View style={styles.field}>
        <View style={styles.switchRow}>
          <View style={styles.switchLabel}>
            <Text style={[styles.label, { color: colors.mutedForeground, marginBottom: 2 }]}>
              Stop on a date
            </Text>
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>
              Off means it keeps going until you stop it.
            </Text>
          </View>
          <Switch
            value={!!draft.endDate}
            disabled={disabled}
            onValueChange={(on) =>
              set({
                endDate: on
                  ? toDateInput(new Date(Date.now() + 365 * 24 * 60 * 60 * 1000))
                  : null,
              })
            }
            testID="autofund-enddate-toggle"
          />
        </View>
        {draft.endDate ? (
          <DateField
            label="Last funding on or before"
            value={draft.endDate}
            onChange={(endDate) => set({ endDate })}
            min={toDateInput(new Date()) ?? undefined}
            disabled={disabled}
            testID="autofund-enddate"
          />
        ) : null}
      </View>

      {}
      <View
        style={[
          styles.preview,
          { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius },
        ]}
        testID="autofund-preview"
      >
        <Feather name="repeat" size={15} color={colors.primary} />
        <Text style={[styles.previewText, { color: colors.foreground }]}>
          {cadenceSentence(
            draft.frequency,
            draft.executionDay,
            draft.executionHour,
          )}
          {draft.endDate ? `, until ${formatReadableDate(draft.endDate)}` : ''}
        </Text>
      </View>

      {error ? (
        <Text style={[styles.error, { color: colors.destructive }]} testID="autofund-error">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 18 },
  field: { gap: 8 },
  label: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17 },
  segment: { flexDirection: 'row', borderWidth: 1, borderRadius: 999, padding: 4, gap: 4 },
  segmentItem: { flex: 1, minHeight: 40, borderRadius: 999, alignItems: 'center', justifyContent: 'center' },
  weekRow: { flexDirection: 'row', gap: 6 },
  weekChip: { flex: 1, minWidth: 0, paddingHorizontal: 0 },
  pickerRow: { flexDirection: 'row', gap: 12 },
  pickerCell: { flex: 1 },
  chip: {
    minWidth: 44,
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  switchLabel: { flex: 1 },
  preview: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    paddingVertical: 14,
    paddingHorizontal: 16,
  },
  previewText: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5, lineHeight: 19 },
  error: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 18 },
});
