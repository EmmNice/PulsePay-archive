import React, { useRef } from 'react';
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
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

  return (
    <Pressable
      onPress={() => inputRef.current?.focus()}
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
  // Kept in the tree and focusable, but visually absent.
  hidden: {
    position: 'absolute',
    opacity: 0,
    height: 56,
    width: '100%',
  },
});
