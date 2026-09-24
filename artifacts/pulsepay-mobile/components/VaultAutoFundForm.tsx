import React from 'react';
import { ScrollView, StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { CurrencyInput } from '@/components/CurrencyInput';
import { DateField } from '@/components/DateField';
import { formatReadableDate } from '@/lib/displayFormatters';
import {
  cadenceSentence,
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
        <View style={styles.chipRow}>
          {(['daily', 'weekly', 'monthly'] as const).map((f) => (
            <TouchableOpacity
              key={f}
              onPress={() => setFrequency(f)}
              disabled={disabled}
              accessibilityRole="button"
              accessibilityState={{ selected: draft.frequency === f }}
              style={[...chip(draft.frequency === f), styles.chipWide]}
              testID={`autofund-frequency-${f}`}
            >
              <Text style={chipText(draft.frequency === f)}>
                {f === 'daily' ? 'Daily' : f === 'weekly' ? 'Weekly' : 'Monthly'}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      {draft.frequency === 'weekly' ? (
        <View style={styles.field}>
          <Text style={[styles.label, { color: colors.mutedForeground }]}>Which day</Text>
          <View style={styles.chipRow}>
            {WEEKDAYS.map((d) => (
              <TouchableOpacity
                key={d.value}
                onPress={() => set({ executionDay: d.value })}
                disabled={disabled}
                accessibilityRole="button"
                accessibilityLabel={d.long}
                accessibilityState={{ selected: draft.executionDay === d.value }}
                style={chip(draft.executionDay === d.value)}
                testID={`autofund-weekday-${d.value}`}
              >
                <Text style={chipText(draft.executionDay === d.value)}>{d.short}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
      ) : null}

      {draft.frequency === 'monthly' ? (
        <View style={styles.field}>
          <Text style={[styles.label, { color: colors.mutedForeground }]}>Which day of the month</Text>
          <View style={styles.chipRow}>
            {Array.from({ length: maxMonthlyDay }, (_, i) => i + 1).map((d) => (
              <TouchableOpacity
                key={d}
                onPress={() => set({ executionDay: d })}
                disabled={disabled}
                accessibilityRole="button"
                accessibilityState={{ selected: draft.executionDay === d }}
                style={[...chip(draft.executionDay === d), styles.chipDay]}
                testID={`autofund-monthday-${d}`}
              >
                <Text style={chipText(draft.executionDay === d)}>{d}</Text>
              </TouchableOpacity>
            ))}
          </View>
          {}
          <Text style={[styles.hint, { color: colors.mutedForeground }]}>
            Up to the {maxMonthlyDay}th, so the date exists in every month.
          </Text>
        </View>
      ) : null}

      <View style={styles.field}>
        <Text style={[styles.label, { color: colors.mutedForeground }]}>What time</Text>
        {}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.hourRow}
        >
          {Array.from({ length: 24 }, (_, h) => h).map((h) => (
            <TouchableOpacity
              key={h}
              onPress={() => set({ executionHour: h })}
              disabled={disabled}
              accessibilityRole="button"
              accessibilityState={{ selected: draft.executionHour === h }}
              style={[...chip(draft.executionHour === h), styles.chipHour]}
              testID={`autofund-hour-${h}`}
            >
              <Text style={chipText(draft.executionHour === h)}>
                {String(h).padStart(2, '0')}:00
              </Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
      </View>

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
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  hourRow: { flexDirection: 'row', gap: 8, paddingRight: 8 },
  chip: {
    minWidth: 44,
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipWide: { flexGrow: 1 },
  chipDay: { minWidth: 44, paddingHorizontal: 8 },
  chipHour: { minWidth: 62 },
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
