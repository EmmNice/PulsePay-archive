import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useColors } from '@/hooks/useColors';

const PIN_LENGTH = 4;

interface PinPadProps {
  onComplete: (pin: string) => void;
  label?: string;
  error?: string;
  loading?: boolean;
}

/**
 * PIN entry, driven by the phone's own number keyboard.
 *
 * ## Why the device keyboard, not a drawn keypad
 *
 * This used to render its own 3×4 grid of number keys. It was reported as
 * non-standard — every other numeric field on the phone raises the OS number pad,
 * and a bespoke grid is a second thing to learn and a different place to look. So
 * the visible dots stay (they are the feedback that matters) but the input is a
 * real, focused `TextInput` that brings up the native numeric keyboard.
 *
 * The input is present but visually hidden behind the dots; tapping the dots (or
 * the automatic focus on mount) opens the keyboard. `secureTextEntry` keeps the
 * digits out of any predictive strip, and `caretHidden` stops a cursor showing
 * through the transparent field.
 */
export function PinPad({ onComplete, label = 'Enter your PIN', error, loading }: PinPadProps) {
  const colors = useColors();
  const [pin, setPin] = useState('');
  const inputRef = useRef<TextInput>(null);

  const focusInput = useCallback(() => {
    if (!loading) inputRef.current?.focus();
  }, [loading]);

  /*
   * Raise the keyboard as soon as the pad appears. A short delay lets the screen's
   * own transition settle first — focusing mid-transition is the classic way the
   * keyboard fails to show on Android.
   */
  useEffect(() => {
    const t = setTimeout(() => {
      if (!loading) inputRef.current?.focus();
    }, 350);
    return () => clearTimeout(t);
  }, [loading]);

  const handleChange = useCallback(
    (text: string) => {
      if (loading) return;
      const digits = text.replace(/\D/g, '').slice(0, PIN_LENGTH);
      setPin(digits);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      if (digits.length === PIN_LENGTH) {
        /*
         * The dots STAY FILLED until an error clears them (see the effect below).
         * Handing the PIN over and then blanking the field would show four empty
         * dots the instant the request went out — indistinguishable from an
         * untouched prompt, which is what makes a customer retype and authorise
         * twice. On success the screen navigates away.
         */
        setTimeout(() => onComplete(digits), 100);
      }
    },
    [loading, onComplete],
  );

  /*
   * Clear on a rejected PIN so the next attempt starts empty, and re-focus so the
   * customer can type again without hunting for the field.
   */
  useEffect(() => {
    if (error) {
      setPin('');
      const t = setTimeout(() => {
        if (!loading) inputRef.current?.focus();
      }, 50);
      return () => clearTimeout(t);
    }
  }, [error, loading]);

  return (
    <Pressable style={styles.container} onPress={focusInput} accessibilityRole="button" accessibilityLabel={label}>
      <Text style={[styles.label, { color: colors.foreground }]}>{label}</Text>

      {/* Dots — the visible state. The real input sits transparently on top. */}
      <View style={styles.dotsWrap}>
        <View style={styles.dots} pointerEvents="none">
          {Array.from({ length: PIN_LENGTH }).map((_, i) => (
            <View
              key={i}
              style={[
                styles.dot,
                { backgroundColor: i < pin.length ? colors.primary : colors.border },
              ]}
            />
          ))}
        </View>
        <TextInput
          ref={inputRef}
          value={pin}
          onChangeText={handleChange}
          keyboardType="number-pad"
          inputMode="numeric"
          maxLength={PIN_LENGTH}
          secureTextEntry
          caretHidden
          autoFocus
          editable={!loading}
          textContentType={Platform.OS === 'ios' ? 'oneTimeCode' : 'none'}
          style={styles.hiddenInput}
          accessibilityLabel={label}
          testID="pin-input"
        />
      </View>

      {error ? (
        <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    gap: 24,
    paddingVertical: 8,
  },
  label: {
    fontFamily: 'Outfit_600SemiBold',
    fontSize: 18,
  },
  dotsWrap: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  dots: {
    flexDirection: 'row',
    gap: 16,
  },
  dot: {
    width: 14,
    height: 14,
    borderRadius: 7,
  },
  // Real input, laid over the dots and made invisible: it must keep real size so it
  // reliably takes focus on Android (a 0×0 field often will not), so it covers the
  // dots area at zero opacity with the caret hidden.
  hiddenInput: {
    ...StyleSheet.absoluteFillObject,
    opacity: 0,
    color: 'transparent',
  },
  error: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    textAlign: 'center',
    marginTop: -12,
  },
});
