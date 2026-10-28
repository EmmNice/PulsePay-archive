import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import {
  type CalendarDate,
  MONTH_NAMES,
  clampDate,
  dayOptions,
  formatLongDate,
  initialPickerDate,
  monthOptions,
  parseIsoDate,
  toIsoDate,
  yearOptions,
} from '@/lib/datePicker';

const ROW_HEIGHT = 44;

/**
 * A date field that is chosen, not typed.
 *
 * The date of birth used to be a free-text box with a "YYYY-MM-DD" placeholder. Customers
 * typed "2003-12-2", "2002/12/22" and similar; the server's strict format check then refused
 * it, or the Save button stayed disabled with no explanation. Picking from day, month and
 * year columns cannot produce a malformed or impossible date, and the bounds stop it offering
 * one the server would refuse (a minor, or 1890).
 *
 * Pure JavaScript on purpose: a native date-picker module would only reach customers in a new
 * store build, while this ships in an over-the-air update. Values are ISO `YYYY-MM-DD`.
 */
export function DatePickerField({
  label,
  value,
  onChange,
  min,
  max,
  placeholder = 'Select a date',
  disabled,
  error,
  testID,
}: {
  label?: string;
  value: string;
  onChange: (iso: string) => void;
  /** ISO lower bound, inclusive. */
  min: string;
  /** ISO upper bound, inclusive. */
  max: string;
  placeholder?: string;
  disabled?: boolean;
  error?: string;
  testID?: string;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);

  const bounds = useMemo(() => {
    const lo = parseIsoDate(min) ?? { year: 1900, month: 1, day: 1 };
    const hi = parseIsoDate(max) ?? { year: new Date().getFullYear(), month: 12, day: 31 };
    return { lo, hi };
  }, [min, max]);

  const [draft, setDraft] = useState<CalendarDate>(() =>
    initialPickerDate(value, bounds.lo, bounds.hi),
  );

  useEffect(() => {
    if (open) setDraft(initialPickerDate(value, bounds.lo, bounds.hi));
  }, [open, value, bounds]);

  const shown = formatLongDate(value);

  const pick = (patch: Partial<CalendarDate>) =>
    setDraft((current) => clampDate({ ...current, ...patch }, bounds.lo, bounds.hi));

  return (
    <View style={styles.wrapper}>
      {label ? (
        <Text style={[styles.label, { color: colors.mutedForeground }]}>{label}</Text>
      ) : null}

      <TouchableOpacity
        onPress={() => !disabled && setOpen(true)}
        activeOpacity={0.7}
        testID={testID}
        style={[
          styles.field,
          {
            backgroundColor: colors.card,
            borderColor: error ? colors.destructive : colors.border,
            borderRadius: colors.radius,
            opacity: disabled ? 0.6 : 1,
          },
        ]}
        accessibilityRole="button"
        accessibilityLabel={`${label ?? 'Date'}${shown ? `, ${shown}` : ''}`}
        accessibilityHint="Opens a date picker"
        accessibilityState={{ disabled: !!disabled }}
      >
        <Text
          style={[styles.fieldText, { color: shown ? colors.foreground : colors.mutedForeground }]}
          numberOfLines={1}
        >
          {shown || placeholder}
        </Text>
        <Feather name="calendar" size={18} color={colors.mutedForeground} />
      </TouchableOpacity>

      {error ? <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text> : null}

      <Modal visible={open} transparent animationType="slide" onRequestClose={() => setOpen(false)}>
        <Pressable style={styles.scrim} onPress={() => setOpen(false)} />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.background,
              paddingBottom: insets.bottom + 16,
              borderColor: colors.border,
            },
          ]}
          accessibilityViewIsModal
        >
          <View style={styles.sheetHeader}>
            <Text style={[styles.sheetTitle, { color: colors.foreground }]}>{label ?? 'Choose a date'}</Text>
            <TouchableOpacity onPress={() => setOpen(false)} hitSlop={10} accessibilityLabel="Close">
              <Feather name="x" size={20} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>

          <Text style={[styles.preview, { color: colors.foreground }]}>
            {formatLongDate(toIsoDate(draft))}
          </Text>

          <View style={styles.columns}>
            <Column
              title="Day"
              items={dayOptions(draft.year, draft.month, bounds.lo, bounds.hi).map((d) => ({
                key: d,
                label: String(d),
              }))}
              selected={draft.day}
              onSelect={(day) => pick({ day })}
            />
            <Column
              title="Month"
              wide
              items={monthOptions(draft.year, bounds.lo, bounds.hi).map((m) => ({
                key: m,
                label: MONTH_NAMES[m - 1],
              }))}
              selected={draft.month}
              onSelect={(month) => pick({ month })}
            />
            <Column
              title="Year"
              items={yearOptions(bounds.lo, bounds.hi).map((y) => ({ key: y, label: String(y) }))}
              selected={draft.year}
              onSelect={(year) => pick({ year })}
            />
          </View>

          <Button
            title="Done"
            size="lg"
            onPress={() => {
              onChange(toIsoDate(draft));
              setOpen(false);
            }}
            style={styles.done}
          />
        </View>
      </Modal>
    </View>
  );
}

function Column({
  title,
  items,
  selected,
  onSelect,
  wide,
}: {
  title: string;
  items: { key: number; label: string }[];
  selected: number;
  onSelect: (key: number) => void;
  wide?: boolean;
}) {
  const colors = useColors();
  const ref = useRef<ScrollView>(null);
  const index = Math.max(0, items.findIndex((i) => i.key === selected));

  // Bring the selection into view when the sheet opens or the list changes length.
  useEffect(() => {
    const timer = setTimeout(() => {
      ref.current?.scrollTo({ y: Math.max(0, (index - 2) * ROW_HEIGHT), animated: false });
    }, 0);
    return () => clearTimeout(timer);
  }, [index, items.length]);

  return (
    <View style={[styles.column, wide && styles.columnWide]}>
      <Text style={[styles.columnTitle, { color: colors.mutedForeground }]}>{title}</Text>
      <ScrollView
        ref={ref}
        style={[styles.columnList, { borderColor: colors.border, borderRadius: colors.radius }]}
        showsVerticalScrollIndicator={false}
        nestedScrollEnabled
      >
        {items.map((item) => {
          const active = item.key === selected;
          return (
            <TouchableOpacity
              key={item.key}
              onPress={() => onSelect(item.key)}
              style={[styles.row, active && { backgroundColor: `${colors.primary}22` }]}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              accessibilityLabel={`${title} ${item.label}`}
            >
              <Text
                style={[
                  styles.rowText,
                  {
                    color: active ? colors.primary : colors.foreground,
                    fontFamily: active ? 'PlusJakartaSans_700Bold' : 'PlusJakartaSans_400Regular',
                  },
                ]}
              >
                {item.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: { gap: 6 },
  label: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1.5,
    height: 50,
    paddingHorizontal: 14,
    gap: 8,
  },
  fieldText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, flex: 1 },
  error: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: {
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 6,
    paddingHorizontal: 16,
    gap: 12,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    paddingVertical: 12,
  },
  sheetTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  preview: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 20, textAlign: 'center' },
  columns: { flexDirection: 'row', gap: 10 },
  column: { flex: 1, gap: 6 },
  columnWide: { flex: 1.6 },
  columnTitle: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12, textAlign: 'center' },
  columnList: { height: ROW_HEIGHT * 5, borderWidth: 1 },
  row: { height: ROW_HEIGHT, alignItems: 'center', justifyContent: 'center' },
  rowText: { fontSize: 15 },
  done: { marginTop: 4 },
});
