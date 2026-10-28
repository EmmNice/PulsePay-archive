import React, { useCallback, useEffect, useRef } from 'react';
import {
  AppState,
  type AppStateStatus,
  InteractionManager,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useColors } from '@/hooks/useColors';

export function OtpInput({
  value,
  onChange,
  length = 6,
  autoFocus = true,
  editable = true,
  onSubmit,
}: {
  value: string;
  onChange: (next: string) => void;
  length?: number;
  autoFocus?: boolean;
  editable?: boolean;
  onSubmit?: () => void;
}) {
  const colors = useColors();
  const inputRef = useRef<TextInput>(null);
  const digits = value.split('');
  const appState = useRef<AppStateStatus>(AppState.currentState);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const focusInput = useCallback(() => {
    if (!editable) return;
    const task = InteractionManager.runAfterInteractions(() => {
      const t = setTimeout(() => inputRef.current?.focus(), 120);
      timers.current.push(t);
    });
    return () => task.cancel();
  }, [editable]);

  useEffect(
    () => () => {
      timers.current.forEach(clearTimeout);
      timers.current = [];
    },
    [],
  );

  useEffect(() => {
    if (!autoFocus) return;
    const sub = AppState.addEventListener('change', (next) => {
      const prev = appState.current;
      appState.current = next;
      if (next === 'active' && prev !== 'active') focusInput();
    });
    return () => sub.remove();
  }, [autoFocus, focusInput]);

  useFocusEffect(
    useCallback(() => {
      if (!autoFocus) return;
      focusInput();
    }, [autoFocus, focusInput]),
  );

  return (
    <Pressable
      onPress={focusInput}
      style={styles.row}
      accessibilityLabel={`Enter the ${length} digit code`}
    >
      {Array.from({ length }).map((_, i) => {
        const filled = i < digits.length;
        const isCursor = i === digits.length && editable;
        return (
          <View
            key={i}
            style={[
              styles.box,
              {
                backgroundColor: colors.card,
                borderColor: isCursor
                  ? colors.primary
                  : filled
                    ? colors.input
                    : colors.border,
                borderRadius: colors.radius,
              },
            ]}
          >
            <Text style={[styles.digit, { color: colors.foreground }]}>
              {digits[i] ?? ''}
            </Text>
          </View>
        );
      })}

      <TextInput
        ref={inputRef}
        value={value}
        onChangeText={(t) => onChange(t.replace(/\D/g, '').slice(0, length))}
        keyboardType="number-pad"
        textContentType="oneTimeCode"
        autoComplete={Platform.OS === 'android' ? 'sms-otp' : 'one-time-code'}
        maxLength={length}
        autoFocus={autoFocus}
        editable={editable}
        onSubmitEditing={onSubmit}
        style={styles.hidden}
        caretHidden
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: 8, justifyContent: 'space-between' },
  box: {
    flex: 1,
    height: 56,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  digit: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 22 },
  hidden: {
    position: 'absolute',
    opacity: 0,
    top: 0,
    left: 0,
    right: 0,
    height: 56,
    width: '100%',
  },
});
