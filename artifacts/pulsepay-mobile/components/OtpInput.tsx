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

/**
 * Six-digit code entry.
 *
 * Implemented as ONE hidden TextInput behind six drawn boxes, rather than six
 * separate inputs. Six real inputs fight the Android autofill and SMS
 * autocomplete: the platform delivers the whole code to the focused field, which
 * then holds "123456" in a maxLength-1 box and drops five digits. A single field
 * with `autoComplete="sms-otp"` lets the one-tap SMS suggestion work, which is
 * the difference between a customer tapping once and retyping from memory after
 * switching to their messages app.
 *
 * ## Getting the keyboard BACK
 *
 * `autoFocus` fires once, on mount. Every code we send by email requires the
 * customer to switch to their mail app and return — and on return the field is no
 * longer focused and the keyboard is gone. That was reported as the keyboard
 * disappearing during verification with no way to bring it back.
 *
 * Three things restore it, because any one of them alone leaves a gap:
 *
 *   1. **AppState → active.** Covers exactly the "went to fetch the code" case.
 *   2. **Screen focus** (`useFocusEffect`). Covers navigating back to the screen,
 *      which fires no AppState change at all.
 *   3. **Tapping the boxes.** The manual fallback, and the reason the input is
 *      stretched across the whole row rather than collapsed to 0×0 — a zero-sized
 *      view is unreliable to focus on Android, so a tap could fail to raise the
 *      keyboard even when the handler ran.
 *
 * Refocus is deferred through `InteractionManager` and a frame delay: calling
 * `focus()` while the app is still processing the foreground transition is
 * silently dropped on both platforms, which looks exactly like the bug it is
 * meant to fix.
 */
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
      // A second hop: on Android the window can still be settling when
      // interactions report as finished, and focus() is dropped without error.
      const t = setTimeout(() => inputRef.current?.focus(), 120);
      timers.current.push(t);
    });
    return () => task.cancel();
  }, [editable]);

  // Clear any pending focus attempts on unmount so a timer cannot fire against a
  // torn-down ref.
  useEffect(
    () => () => {
      timers.current.forEach(clearTimeout);
      timers.current = [];
    },
    [],
  );

  /* 1. Returning to the app — the "I went to my email for the code" case. */
  useEffect(() => {
    if (!autoFocus) return;
    const sub = AppState.addEventListener('change', (next) => {
      const prev = appState.current;
      appState.current = next;
      if (next === 'active' && prev !== 'active') focusInput();
    });
    return () => sub.remove();
  }, [autoFocus, focusInput]);

  /* 2. The screen becoming focused, which emits no AppState change. */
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
        // Strip non-digits rather than relying on the numeric keyboard alone:
        // hardware keyboards and paste both bypass the on-screen keypad.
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
  digit: { fontFamily: 'Outfit_600SemiBold', fontSize: 22 },
  /*
   * Invisible but full-size and on top, so a tap anywhere on the row lands on the
   * real input. Deliberately NOT 0×0: a zero-sized input is unreliable to focus
   * on Android, which is how the keyboard could stay hidden even after the tap
   * handler ran.
   */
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
