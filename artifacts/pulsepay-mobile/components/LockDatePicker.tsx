import React, { useMemo, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import {
  WEEKDAY_INITIALS,
  formatLockDate,
  isSameDay,
  isSelectableLockDate,
  lockDaysUntil,
  monthGrid,
  monthHasSelectableDay,
  monthTitle,
} from '@/lib/vaultLogic';

export function LockDatePicker({
  visible,
  onClose,
  onConfirm,
  min,
  max,
  initial,
}: {
  visible: boolean;
  onClose: () => void;
  onConfirm: (date: Date, days: number) => void;
  min: Date;
  max: Date;
  initial?: Date | null;
}) {
  const colors = useColors();

  const [selected, setSelected] = useState<Date | null>(initial ?? null);
  const [cursor, setCursor] = useState(() => {
    const from = initial ?? min;
    return { year: from.getFullYear(), month: from.getMonth() };
  });

  const weeks = useMemo(() => monthGrid(cursor.year, cursor.month), [cursor]);

  const step = (delta: number) => {
    const next = new Date(cursor.year, cursor.month + delta, 1);
    setCursor({ year: next.getFullYear(), month: next.getMonth() });
  };

  const canGoBack = monthHasSelectableDay(cursor.year, cursor.month - 1, min, max);
  const canGoForward = monthHasSelectableDay(cursor.year, cursor.month + 1, min, max);

  const days = selected ? lockDaysUntil(selected) : 0;

  return (
    <Modal visible={visible} transparent animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <View style={styles.fill}>
        <Pressable style={styles.scrim} onPress={onClose} accessibilityLabel="Dismiss" />

        <View style={[styles.card, { backgroundColor: colors.background, borderColor: colors.border }]}>
          <View style={styles.head}>
            <Text style={[styles.title, { color: colors.foreground }]}>Unlock on</Text>
            <Pressable onPress={onClose} hitSlop={12} accessibilityRole="button" accessibilityLabel="Close">
              <Feather name="x" size={20} color={colors.mutedForeground} />
            </Pressable>
          </View>

          {}
          <View style={styles.monthRow}>
            <Pressable
              onPress={() => canGoBack && step(-1)}
              disabled={!canGoBack}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Previous month"
              accessibilityState={{ disabled: !canGoBack }}
              testID="lock-month-prev"
            >
              <Feather
                name="chevron-left"
                size={22}
                color={canGoBack ? colors.foreground : colors.border}
              />
            </Pressable>
            <Text style={[styles.monthTitle, { color: colors.foreground }]}>
              {monthTitle(cursor.year, cursor.month)}
            </Text>
            <Pressable
              onPress={() => canGoForward && step(1)}
              disabled={!canGoForward}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Next month"
              accessibilityState={{ disabled: !canGoForward }}
              testID="lock-month-next"
            >
              <Feather
                name="chevron-right"
                size={22}
                color={canGoForward ? colors.foreground : colors.border}
              />
            </Pressable>
          </View>

          <View style={styles.weekRow}>
            {WEEKDAY_INITIALS.map((d, i) => (
              <Text key={i} style={[styles.weekday, { color: colors.mutedForeground }]}>
                {d}
              </Text>
            ))}
          </View>

          {}
          {weeks.map((week, wi) => (
            <View key={wi} style={styles.weekRow}>
              {week.map((date, di) => {
                const selectable = isSelectableLockDate(date, min, max);
                const active = isSameDay(date, selected);
                return (
                  <Pressable
                    key={di}
                    onPress={() => selectable && date && setSelected(date)}
                    disabled={!selectable}
                    style={[
                      styles.day,
                      active && { backgroundColor: colors.primary, borderRadius: 999 },
                    ]}
                    accessibilityRole={date ? 'button' : undefined}
                    accessibilityLabel={date ? formatLockDate(date) : undefined}
                    accessibilityState={{ disabled: !selectable, selected: active }}
                    testID={date ? `lock-day-${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}` : undefined}
                  >
                    <Text
                      style={[
                        styles.dayText,
                        {
                          color: active
                            ? colors.primaryForeground
                            : selectable
                              ? colors.foreground
                              :
                                colors.border,
                        },
                      ]}
                    >
                      {date ? date.getDate() : ''}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ))}

          {}
          <Text style={[styles.summary, { color: selected ? colors.foreground : colors.mutedForeground }]}>
            {selected
              ? `${formatLockDate(selected)} · ${days} ${days === 1 ? 'day' : 'days'}`
              : 'Choose a date to lock until.'}
          </Text>

          <Button
            title="Use this date"
            onPress={() => selected && onConfirm(selected, days)}
            disabled={!selected || days <= 0}
            testID="lock-date-confirm"
          />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, justifyContent: 'center', padding: 20 },
  scrim: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.5)' },
  card: { borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, padding: 18, gap: 10 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  monthRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 4 },
  monthTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  weekRow: { flexDirection: 'row' },
  weekday: { flex: 1, textAlign: 'center', fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
  day: { flex: 1, aspectRatio: 1, alignItems: 'center', justifyContent: 'center' },
  dayText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
  summary: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, textAlign: 'center', paddingVertical: 4 },
});
