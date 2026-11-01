import React from 'react';
import { useEffect, useRef } from 'react';
import { Animated, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useColors } from '@/hooks/useColors';
import { useSecureScreen } from '@/lib/secureScreen';

export const PIN_LENGTH = 4;

const SHAKE_DISTANCE = 9;

export function PinPromptHeader({
  onBack,
  testID = 'pin-back',
}: {
  onBack?: () => void;
  testID?: string;
}) {
  const colors = useColors();
  return (
    <View style={styles.header}>
      {onBack ? (
        <TouchableOpacity
          onPress={onBack}
          hitSlop={14}
          accessibilityRole="button"
          accessibilityLabel="Back"
          testID={testID}
        >
          <Feather name="arrow-left" size={20} color={colors.mutedForeground} />
        </TouchableOpacity>
      ) : (
        <View style={{ width: 20 }} />
      )}
      <Text style={[styles.headerTitle, { color: colors.mutedForeground }]}>Enter PIN</Text>
      <View style={{ width: 20 }} />
    </View>
  );
}

export function PinKeypad({
  value,
  onChange,
  onComplete,
  disabled = false,
  error,
  testIDPrefix = 'pin',
  length = PIN_LENGTH,
  variant = 'default',
  leftAction,
}: {
  value: string;
  onChange: (next: string) => void;
  onComplete: (pin: string) => void;
  disabled?: boolean;
  error?: string;
  testIDPrefix?: string;
  /** Digits to collect: 4 for the transaction PIN, 6 for the app passcode. */
  length?: number;
  /**
   * `lock` is the app lock, laid out like Kuda's: small solid dots, digits spread across the
   * width, `leftAction` in the bottom-left key and a backspace that appears once a digit is typed.
   */
  variant?: 'default' | 'lock';
  leftAction?: { label: string; onPress: () => void; color?: string; testID?: string };
}) {
  useSecureScreen('pin-keypad');
  const lock = variant === 'lock';
  const colors = useColors();

  const shake = useRef(new Animated.Value(0)).current;
  const previousLength = useRef(value.length);

  useEffect(() => {
    const wasFull = previousLength.current >= length;
    previousLength.current = value.length;
    if (!error || !wasFull || value.length !== 0) return;
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
    Animated.sequence([
      Animated.timing(shake, { toValue: -SHAKE_DISTANCE, duration: 45, useNativeDriver: true }),
      Animated.timing(shake, { toValue: SHAKE_DISTANCE, duration: 55, useNativeDriver: true }),
      Animated.timing(shake, { toValue: -SHAKE_DISTANCE * 0.6, duration: 50, useNativeDriver: true }),
      Animated.timing(shake, { toValue: SHAKE_DISTANCE * 0.4, duration: 45, useNativeDriver: true }),
      Animated.timing(shake, { toValue: 0, duration: 45, useNativeDriver: true }),
    ]).start();
  }, [value, error, shake]);

  const press = (key: string) => {
    if (disabled) return;
    void Haptics.impactAsync(
      key === 'del' ? Haptics.ImpactFeedbackStyle.Light : Haptics.ImpactFeedbackStyle.Medium,
    ).catch(() => {});
    if (key === 'del') {
      onChange(value.slice(0, -1));
      return;
    }
    if (value.length >= length) return;
    const next = value + key;
    onChange(next);
    if (next.length === length) {
      setTimeout(() => onComplete(next), 110);
    }
  };

  return (
    <View style={[styles.wrap, lock && styles.lockWrap]}>
      {}
      <Animated.View style={[styles.boxes, lock && styles.lockDots, { transform: [{ translateX: shake }] }]}>
        {Array.from({ length }).map((_, i) => {
          const filled = i < value.length;
          return lock ? (
            <View
              key={i}
              style={[
                styles.lockDot,
                {
                  backgroundColor: error
                    ? colors.destructive
                    : filled
                      ? colors.foreground
                      : colors.mutedForeground,
                  opacity: filled || error ? 1 : 0.55,
                },
                filled && styles.lockDotFilled,
              ]}
            />
          ) : (
            <View
              key={i}
              style={[
                styles.box,
                {
                  borderColor: error ? colors.destructive : filled ? colors.primary : colors.border,
                  backgroundColor: filled ? colors.primary : 'transparent',
                },
              ]}
            />
          );
        })}
      </Animated.View>

      {error ? (
        <Text style={[styles.error, { color: colors.destructive }]} testID={`${testIDPrefix}-error`}>
          {error}
        </Text>
      ) : null}

      <View style={[styles.keypad, lock && styles.lockKeypad, disabled && styles.keypadDisabled]}>
        {ROWS.map((row, ri) => (
          <View key={ri} style={[styles.keyRow, lock && styles.lockKeyRow]}>
            {row.map((key, ki) =>
              lock && key === '' && leftAction ? (
                <Pressable
                  key={ki}
                  onPress={leftAction.onPress}
                  accessibilityRole="button"
                  accessibilityLabel={leftAction.label}
                  testID={leftAction.testID ?? `${testIDPrefix}-left-action`}
                  style={[styles.key, styles.lockKey]}
                >
                  <Text style={[styles.lockActionText, { color: leftAction.color ?? colors.destructive }]} numberOfLines={1}>
                    {leftAction.label}
                  </Text>
                </Pressable>
              ) : key === '' || (lock && key === 'del' && value.length === 0) ? (
                <View key={ki} style={[styles.keySpacer, lock && styles.lockKey]} />
              ) : (
                <Pressable
                  key={ki}
                  onPress={() => press(key)}
                  disabled={disabled}
                  accessibilityRole="button"
                  accessibilityLabel={key === 'del' ? 'Delete' : key}
                  testID={`${testIDPrefix}-key-${key}`}
                  style={({ pressed }) => [
                    styles.key,
                    lock && styles.lockKey,
                    // Plain digits, no circles, like Kuda; a soft circle shows only while pressed.
                    pressed && { backgroundColor: colors.muted },
                  ]}
                >
                  {key === 'del' ? (
                    lock ? (
                      <Feather name="delete" size={26} color={colors.foreground} />
                    ) : (
                      <Text style={[styles.deleteText, { color: colors.destructive }]}>Delete</Text>
                    )
                  ) : (
                    <Text style={[styles.keyText, lock && styles.lockKeyText, { color: colors.foreground }]}>{key}</Text>
                  )}
                </Pressable>
              ),
            )}
          </View>
        ))}
      </View>
    </View>
  );
}

const ROWS: readonly string[][] = [
  ['1', '2', '3'],
  ['4', '5', '6'],
  ['7', '8', '9'],
  ['', '0', 'del'],
];

const styles = StyleSheet.create({
  wrap: { gap: 14 },
  boxes: { flexDirection: 'row', justifyContent: 'center', gap: 22, paddingVertical: 10 },
  box: {
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 1.5,
  },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, textAlign: 'center' },

  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  headerTitle: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 13,
    letterSpacing: 0.3,
    textTransform: 'uppercase',
  },

  keypad: { gap: 18, marginTop: 4 },
  keypadDisabled: { opacity: 0.45 },
  keyRow: { flexDirection: 'row', gap: 18, justifyContent: 'center' },
  key: {
    width: 76,
    height: 76,
    borderRadius: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keySpacer: { width: 76, height: 76 },
  keyText: { fontFamily: 'PlusJakartaSans_800ExtraBold', fontSize: 32 },
  deleteText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 16 },

  // The app lock, after Kuda.
  // Full width, so the three columns reach the screen edges as Kuda's do.
  lockWrap: { alignSelf: 'stretch', width: '100%' },
  lockDots: { gap: 30, paddingVertical: 14 },
  lockDot: { width: 8, height: 8, borderRadius: 4 },
  lockDotFilled: { width: 10, height: 10, borderRadius: 5 },
  lockKeypad: { alignSelf: 'stretch', gap: 18, marginTop: 20 },
  lockKeyRow: { justifyContent: 'space-between', gap: 0, paddingHorizontal: 0 },
  lockKey: { width: 96, height: 62, borderRadius: 31 },
  lockKeyText: { fontSize: 36, letterSpacing: -0.5 },
  lockActionText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 16 },
});
