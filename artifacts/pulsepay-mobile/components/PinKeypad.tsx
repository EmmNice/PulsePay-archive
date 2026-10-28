import React from 'react';
import { useEffect, useRef } from 'react';
import { Animated, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useColors } from '@/hooks/useColors';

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
}: {
  value: string;
  onChange: (next: string) => void;
  onComplete: (pin: string) => void;
  disabled?: boolean;
  error?: string;
  testIDPrefix?: string;
}) {
  const colors = useColors();

  const shake = useRef(new Animated.Value(0)).current;
  const previousLength = useRef(value.length);

  useEffect(() => {
    const wasFull = previousLength.current >= PIN_LENGTH;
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
    if (value.length >= PIN_LENGTH) return;
    const next = value + key;
    onChange(next);
    if (next.length === PIN_LENGTH) {
      setTimeout(() => onComplete(next), 110);
    }
  };

  return (
    <View style={styles.wrap}>
      {}
      <Animated.View style={[styles.boxes, { transform: [{ translateX: shake }] }]}>
        {Array.from({ length: PIN_LENGTH }).map((_, i) => {
          const filled = i < value.length;
          return (
            <View
              key={i}
              style={[
                styles.box,
                {
                  borderColor: error ? colors.destructive : filled ? colors.primary : colors.border,
                  backgroundColor: filled ? `${colors.primary}14` : colors.card,
                },
              ]}
            >
              {filled ? <View style={[styles.boxDot, { backgroundColor: colors.primary }]} /> : null}
            </View>
          );
        })}
      </Animated.View>

      {error ? (
        <Text style={[styles.error, { color: colors.destructive }]} testID={`${testIDPrefix}-error`}>
          {error}
        </Text>
      ) : null}

      <View style={[styles.keypad, disabled && styles.keypadDisabled]}>
        {ROWS.map((row, ri) => (
          <View key={ri} style={styles.keyRow}>
            {row.map((key, ki) =>
              key === '' ? (
                <View key={ki} style={styles.keySpacer} />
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
                    key !== 'del' && { backgroundColor: colors.card, borderColor: colors.border },
                    pressed &&
                      key !== 'del' && {
                        backgroundColor: colors.muted,
                        transform: [{ scale: 0.97 }],
                      },
                  ]}
                >
                  {key === 'del' ? (
                    <Feather name="delete" size={22} color={colors.mutedForeground} />
                  ) : (
                    <Text style={[styles.keyText, { color: colors.foreground }]}>{key}</Text>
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
  boxes: { flexDirection: 'row', justifyContent: 'center', gap: 14 },
  box: {
    width: 54,
    height: 60,
    borderRadius: 14,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  boxDot: { width: 12, height: 12, borderRadius: 6 },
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
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keySpacer: { width: 76, height: 76 },
  keyText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 26 },
});
