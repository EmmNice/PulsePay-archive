import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';

/**
 * A drawn 3×4 numeric keypad, and the dots above it.
 *
 * ## Why a drawn keypad and not the system keyboard
 *
 * A PIN entered inside a bottom sheet CANNOT use the OS keyboard. The sheet is anchored to the
 * bottom of the window and the keyboard opens over the bottom of the window, so the keyboard
 * covers the thing the customer is typing into — the dots, the title, and the reason they are
 * being asked. That is not a layout that can be nudged into working: on Android the keyboard is
 * roughly 40% of the screen and the sheet is shorter than that.
 *
 * `KeyboardAvoidingView` is the usual answer and it is the wrong one here. It translates the
 * sheet up by the keyboard's height, which on a sheet already pinned to the bottom means the
 * sheet's own padding, the grabber and the cancel affordance are pushed off the top of a
 * 92%-max-height container — and the amount of translation depends on which keyboard the
 * customer has installed. A drawn keypad removes the variable instead of compensating for it.
 *
 * ## Why this is shared rather than copied
 *
 * `CheckoutSheet` already had exactly this keypad inline, and `PinSheet` did not — it wrapped
 * `PinPad`, which raises the system keyboard by design. So the bill flows were fine and every
 * other in-sheet PIN (enabling face unlock, card PIN, vault) was covered by the keyboard. One
 * component means a sheet cannot be added later that quietly gets the broken variant.
 *
 * ## This is now the keypad for every MONEY PIN, full-screen included
 *
 * The line here used to read: "`PinPad` is still correct where it is used FULL-SCREEN: there
 * the keyboard has room, and a real focused input is better for accessibility and for password
 * managers." A customer disproved it — Send-to-PulsePay, which is full-screen, "does not give
 * the transfer UI like other banks when you want to type your pin", while Bank Transfer (this
 * keypad, via `CheckoutSheet`) does.
 *
 * The room argument is weakest exactly where it was invoked: on the reported device the system
 * keyboard took ~45% of the screen to collect four digits, leaving a void between the summary
 * and the keys. And the OS keyboard puts a clipboard button — with clipboard HISTORY on Samsung
 * — a mic and an emoji picker directly beside a secret that authorises a debit. No password
 * manager fills a 4-digit transaction PIN, and every key here carries an
 * `accessibilityRole` and label, so neither half of the original trade holds.
 *
 * So `PinStepUp` renders this now, which covers all six PIN-authorised money flows. `PinPad`
 * remains correct for SETTING a PIN and for genuinely text-like surfaces — pin-setup,
 * security, vault-detail and PinSheet still use it.
 *
 * ## Why the dots live here too
 *
 * They are the display half of the same control. Splitting them left each caller deciding how
 * many dots to draw and how to mark the filled ones, which is how the two existing PIN
 * surfaces ended up looking different from each other.
 */

export const PIN_LENGTH = 4;

export function PinKeypad({
  value,
  onChange,
  onComplete,
  disabled = false,
  error,
  /** Distinguishes the two keypads in tests and accessibility trees. */
  testIDPrefix = 'pin',
}: {
  value: string;
  onChange: (next: string) => void;
  /** Called once the last digit lands. The caller owns the request. */
  onComplete: (pin: string) => void;
  disabled?: boolean;
  error?: string;
  testIDPrefix?: string;
}) {
  const colors = useColors();

  const press = (key: string) => {
    if (disabled) return;
    if (key === 'del') {
      onChange(value.slice(0, -1));
      return;
    }
    if (value.length >= PIN_LENGTH) return;
    const next = value + key;
    onChange(next);
    if (next.length === PIN_LENGTH) {
      /*
       * A beat before firing, so the fourth dot is visibly filled before the screen changes.
       * Without it the PIN appears to have been submitted on three digits — the same reason
       * `PinPad` defers by 100ms.
       */
      setTimeout(() => onComplete(next), 110);
    }
  };

  return (
    <View style={styles.wrap}>
      <View style={styles.dots}>
        {Array.from({ length: PIN_LENGTH }).map((_, i) => {
          const filled = i < value.length;
          return (
            <View
              key={i}
              style={[
                styles.dot,
                {
                  backgroundColor: filled ? colors.primary : 'transparent',
                  borderColor: error ? colors.destructive : filled ? colors.primary : colors.border,
                },
              ]}
            />
          );
        })}
      </View>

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
  dots: { flexDirection: 'row', justifyContent: 'center', gap: 16 },
  dot: { width: 14, height: 14, borderRadius: 7, borderWidth: 1.5 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, textAlign: 'center' },
  keypad: { gap: 10 },
  /* Dimmed rather than unmounted while a PIN is checked, so the sheet does not resize. */
  keypadDisabled: { opacity: 0.45 },
  keyRow: { flexDirection: 'row', gap: 10 },
  key: {
    flex: 1,
    height: 56,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /* Same footprint as a key, so the bottom row stays aligned with the three above it. */
  keySpacer: { flex: 1, height: 56 },
  keyText: { fontFamily: 'Outfit_600SemiBold', fontSize: 23 },
});
