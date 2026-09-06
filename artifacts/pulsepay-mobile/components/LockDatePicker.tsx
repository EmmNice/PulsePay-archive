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

/**
 * Pick the day a vault unlocks.
 *
 * ## Why this is drawn rather than the platform picker
 *
 * `@react-native-community/datetimepicker` is a native module, and native modules cannot arrive
 * over the air: the JS bundle would reference something the installed APK does not contain, so the
 * screen would crash rather than degrade. OTA is this app's only delivery channel at the moment, so
 * a native dependency would make the feature undeliverable by the mechanism meant to deliver it.
 *
 * It is the same decision the PIN keypad and the brand marks already made, and it buys the same
 * things: one geometry on both platforms, and no asset or configuration work when iOS ships.
 *
 * ## What it refuses, and why that is not a limitation
 *
 * Only days between tomorrow and a year out are selectable, and the month arrows stop rather than
 * paging into a grid where nothing responds. The server enforces the same ceiling and would refuse
 * a longer period — the point of matching it here is that the customer never picks a date and only
 * then learns it was not allowed.
 *
 * Today is deliberately not selectable. A lock expiring today is not a lock, and creating one would
 * silently produce a Flexible vault while the customer believed they had committed.
 *
 * All the arithmetic is in `lib/vaultLogic.ts` so it is tested without a renderer. Off-by-one
 * errors in a month grid are invisible in review and obvious to whoever taps the wrong day.
 */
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
  /** The chosen day and the whole days until it, so the caller never recomputes the period. */
  onConfirm: (date: Date, days: number) => void;
  min: Date;
  max: Date;
  initial?: Date | null;
}) {
  const colors = useColors();

  const [selected, setSelected] = useState<Date | null>(initial ?? null);
  /*
   * The month on screen. Opens on the selected day's month when there is one, so reopening the
   * picker to adjust a choice does not start the customer back at today.
   */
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

          {/* ── Month navigation ─────────────────────────────────────────── */}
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

          {/* ── The grid ─────────────────────────────────────────────────── */}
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
                              : /*
                                 * Dimmed rather than hidden. A blank cell where a date should be
                                 * reads as a rendering fault; a greyed one reads as unavailable,
                                 * which is what it is.
                                 */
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

          {/*
            The chosen date restated as a period, because `lockDays` is what gets sent and the
            penalty is described in days everywhere else. Seeing both is what stops "the 14th"
            from turning out to be nine months away.
          */}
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
  title: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  monthRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 4 },
  monthTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  weekRow: { flexDirection: 'row' },
  weekday: { flex: 1, textAlign: 'center', fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
  day: { flex: 1, aspectRatio: 1, alignItems: 'center', justifyContent: 'center' },
  dayText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
  summary: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, textAlign: 'center', paddingVertical: 4 },
});
