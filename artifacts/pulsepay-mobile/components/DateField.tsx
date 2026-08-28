import React, { useEffect, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { formatYmd, parseYmd, shortDate, type Ymd } from '@workspace/statement-period';

import { useColors } from '@/hooks/useColors';
import {
  WEEKDAY_INITIALS,
  canGoBack,
  canGoForward,
  isDaySelectable,
  monthMatrix,
  monthTitle,
  shiftMonth,
} from '@/lib/calendarLogic';

/**
 * A date field that opens a calendar in a bottom sheet.
 *
 * Hand-built rather than `@react-native-community/datetimepicker`, which would add a
 * native module — and therefore a new prebuild and a new binary — to render a grid of
 * numbers. It also renders as a platform dialog that ignores the app's type and colour
 * tokens, and cannot be exercised in a test at all.
 *
 * All the arithmetic is in `lib/calendarLogic.ts`, under test. This file only lays it
 * out. Values in and out are `YYYY-MM-DD`, the same strings the API takes, so nothing
 * here has to know about timezones: a calendar date is a calendar date.
 */
export function DateField({
  label,
  value,
  min,
  max,
  onChange,
  disabled,
  testID,
}: {
  label: string;
  /** `YYYY-MM-DD`. */
  value: string;
  min?: string | null;
  max?: string | null;
  onChange: (value: string) => void;
  disabled?: boolean;
  testID?: string;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);

  const selected = parseYmd(value);
  const minYmd = min ? parseYmd(min) : null;
  const maxYmd = max ? parseYmd(max) : null;

  const [cursor, setCursor] = useState<{ year: number; month: number }>(() =>
    selected ? { year: selected.year, month: selected.month } : { year: 2026, month: 1 },
  );

  /*
   * Open on the month being displayed, not on wherever the customer last browsed.
   *
   * Without this, changing the dates with a shortcut and then reopening the picker
   * showed a month unrelated to the value in the field.
   */
  useEffect(() => {
    if (open && selected) setCursor({ year: selected.year, month: selected.month });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, value]);

  const rows = monthMatrix(cursor.year, cursor.month);
  const back = canGoBack(cursor, minYmd);
  const forward = canGoForward(cursor, maxYmd);

  const pick = (day: number) => {
    onChange(formatYmd({ year: cursor.year, month: cursor.month, day }));
    setOpen(false);
  };

  return (
    <View style={styles.wrapper}>
      <Text style={[styles.label, { color: colors.mutedForeground }]}>{label}</Text>

      <TouchableOpacity
        onPress={() => !disabled && setOpen(true)}
        activeOpacity={0.7}
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${selected ? shortDate(new Date(`${value}T12:00:00Z`)) : 'not set'}`}
        style={[
          styles.field,
          {
            backgroundColor: colors.card,
            borderColor: colors.border,
            borderRadius: colors.radius,
            opacity: disabled ? 0.6 : 1,
          },
        ]}
      >
        <Text style={[styles.fieldText, { color: selected ? colors.foreground : colors.mutedForeground }]} numberOfLines={1}>
          {/*
            Noon UTC so the label cannot slide a day.
            The value is a calendar date with no time; parsing it at midnight UTC and
            formatting it in Lagos is safe, but noon leaves no doubt in either
            direction if this is ever reused for a westward zone.
          */}
          {selected ? shortDate(new Date(`${value}T12:00:00Z`)) : 'Select a date'}
        </Text>
        <Feather name="calendar" size={17} color={colors.mutedForeground} />
      </TouchableOpacity>

      <Modal visible={open} transparent animationType="slide" onRequestClose={() => setOpen(false)}>
        <Pressable style={styles.scrim} onPress={() => setOpen(false)} />
        <View
          style={[
            styles.sheet,
            { backgroundColor: colors.background, borderColor: colors.border, paddingBottom: insets.bottom + 16 },
          ]}
        >
          <View style={styles.sheetHeader}>
            <Text style={[styles.sheetTitle, { color: colors.foreground }]}>{label}</Text>
            <TouchableOpacity onPress={() => setOpen(false)} hitSlop={10} accessibilityLabel="Close">
              <Feather name="x" size={20} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>

          <View style={styles.monthNav}>
            <TouchableOpacity
              onPress={() => back && setCursor(shiftMonth(cursor, -1))}
              disabled={!back}
              hitSlop={10}
              accessibilityLabel="Previous month"
              style={[styles.navBtn, { opacity: back ? 1 : 0.3 }]}
            >
              <Feather name="chevron-left" size={20} color={colors.foreground} />
            </TouchableOpacity>
            <Text style={[styles.monthTitle, { color: colors.foreground }]}>{monthTitle(cursor)}</Text>
            <TouchableOpacity
              onPress={() => forward && setCursor(shiftMonth(cursor, 1))}
              disabled={!forward}
              hitSlop={10}
              accessibilityLabel="Next month"
              style={[styles.navBtn, { opacity: forward ? 1 : 0.3 }]}
            >
              <Feather name="chevron-right" size={20} color={colors.foreground} />
            </TouchableOpacity>
          </View>

          <View style={styles.weekRow}>
            {WEEKDAY_INITIALS.map((d, i) => (
              <Text key={`${d}-${i}`} style={[styles.weekday, { color: colors.mutedForeground }]}>
                {d}
              </Text>
            ))}
          </View>

          {rows.map((row, ri) => (
            <View key={ri} style={styles.weekRow}>
              {row.map((day, ci) => {
                if (day === null) return <View key={ci} style={styles.cell} />;
                const thisDay: Ymd = { year: cursor.year, month: cursor.month, day };
                const selectable = isDaySelectable(thisDay, minYmd, maxYmd);
                const isSelected =
                  !!selected &&
                  selected.year === thisDay.year &&
                  selected.month === thisDay.month &&
                  selected.day === day;
                return (
                  <TouchableOpacity
                    key={ci}
                    style={styles.cell}
                    disabled={!selectable}
                    onPress={() => pick(day)}
                    accessibilityRole="button"
                    accessibilityLabel={`${day} ${monthTitle(cursor)}`}
                    accessibilityState={{ disabled: !selectable, selected: isSelected }}
                  >
                    <View
                      style={[
                        styles.dayPill,
                        isSelected && { backgroundColor: colors.primary },
                      ]}
                    >
                      <Text
                        style={[
                          styles.dayText,
                          {
                            color: isSelected
                              ? colors.primaryForeground
                              : selectable
                                ? colors.foreground
                                : colors.mutedForeground,
                            // Out-of-range days stay visible but obviously inert, so a
                            // customer can see the day exists rather than assume they
                            // are in the wrong month.
                            opacity: selectable ? 1 : 0.35,
                          },
                        ]}
                      >
                        {day}
                      </Text>
                    </View>
                  </TouchableOpacity>
                );
              })}
            </View>
          ))}
        </View>
      </Modal>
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
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: {
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 6,
    paddingHorizontal: 12,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 8,
    paddingVertical: 12,
  },
  sheetTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  monthNav: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    paddingBottom: 10,
  },
  navBtn: { padding: 8 },
  monthTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  weekRow: { flexDirection: 'row' },
  weekday: {
    flex: 1,
    textAlign: 'center',
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11,
    paddingBottom: 6,
  },
  cell: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 3 },
  dayPill: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dayText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
});
