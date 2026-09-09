import React from 'react';
import { useEffect, useRef } from 'react';
import { Animated, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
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

/** How far the boxes travel each way when a PIN is rejected. */
const SHAKE_DISTANCE = 9;

/**
 * The header every PIN prompt wears: a back arrow, the words ENTER PIN, and a spacer.
 *
 * ## Why it lives here rather than in each prompt
 *
 * Because it did live in each prompt, and that is what the seventh report was about. `CheckoutSheet`
 * drew this row inline; `PinStepUp` drew a tinted card with a shield icon instead. The keypads below
 * them were byte-identical and the screens still read as two different products.
 *
 * Exported from the keypad's own module so the header and the keys cannot be separated. Anything that
 * asks for a PIN gets both, from one definition.
 *
 * ## The back arrow, and iOS
 *
 * Android users have a system back gesture and a hardware-ish back button, so a missing arrow is
 * survivable there. On iOS there is neither: a full-screen PIN step with no arrow and no visible way
 * out is a dead end, and the customer's only move is to kill the app. Reported as "some pad no back
 * arrow".
 *
 * So `onBack` is drawn whenever a caller can honour it, and the spacer keeps ENTER PIN optically
 * centred whether or not it is. A gate is the one place it is deliberately absent — `SectionPinGate`
 * has no previous step, and its way out is the tab bar, which is why it is not a modal.
 */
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

  /**
   * The horizontal shake on a rejected PIN, keyed on the ATTEMPT and not on the message.
   *
   * Driven from inside the keypad rather than from a callback, so every caller gets it without
   * remembering to ask. `useNativeDriver` because a transform is exactly what the native driver
   * exists for; a JS-driven shake on a mid-range Android stutters, and a stuttering error animation
   * reads as the app malfunctioning rather than as the PIN being wrong.
   *
   * ## Why this is NOT `useEffect(..., [error])`
   *
   * It was, and that version shook exactly once per session. `describePinOutcome` resolves
   * `WRONG_PIN` through `CODE_MESSAGES`, which is the SAME CONSTANT SENTENCE on every attempt — so
   * on the second consecutive wrong PIN the `error` string does not change, the effect does not
   * re-run, and the customer gets no shake and no buzz on the attempt where they most need to know
   * something happened.
   *
   * `CheckoutSheet` had already been bitten by precisely this and says so at length: keying a
   * rejection on the copy meant a screen that appended "2 tries left" behaved differently from one
   * that did not. That accident is the proof of the mechanism, and repeating the mistake one
   * component lower would have been worse, because here it is shared by every prompt.
   *
   * So the trigger is the observable fact of a rejection: the caller clears the digits when a PIN
   * comes back wrong, so a full PIN collapsing to an empty one WHILE an error is showing is an
   * attempt that just failed. That signal is per-attempt by construction, needs nothing new from
   * nine callers, and cannot be broken by an edit to a sentence.
   *
   * The digits are cleared by the CALLER, not here. This component is controlled, so clearing its
   * own input would fight the parent for ownership of it.
   */
  const shake = useRef(new Animated.Value(0)).current;
  const previousLength = useRef(value.length);

  useEffect(() => {
    const wasFull = previousLength.current >= PIN_LENGTH;
    previousLength.current = value.length;
    /* A rejection is: an error is showing, and a complete PIN has just been emptied. */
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
    /*
     * A light tap per digit, and it is `void`ed with a catch.
     *
     * `expo-haptics` rejects on a device with no vibrator and on a simulator. An unhandled rejection
     * inside a key handler would surface as a red screen in development and a silent crash report in
     * production — over a vibration. The keypad must work on a phone that cannot buzz.
     */
    /*
     * Medium for a digit, Light for delete — the weighting `CheckoutSheet` used before this keypad
     * absorbed it, and worth keeping rather than flattening to one intensity. Entering a digit is the
     * committing action and should feel more substantial than taking one back.
     */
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
      {/*
        ── THE SAME INDICATOR THE TRANSFER AND BILL SHEETS USE ────────────────────────
        
        This was four 14px hollow circles. `CheckoutSheet` — the bank transfer, the
        PulsePay-to-PulsePay transfer and all four bill flows — has always drawn 54×60
        rounded boxes with a dot inside instead, so the same four digits were being asked
        for in two visibly different ways depending on which screen you were on.
        
        Reported bluntly: the card PIN screens look "static" and not like the normal
        transaction PIN. That is exactly right, and the circles were the difference.
        
        Worth noting how this survived: `PinStepUp`'s own docblock argues at length that
        moving to `PinKeypad` made it match Bank Transfer, because Bank Transfer "goes
        through `CheckoutSheet` and therefore `PinKeypad`". It does not — `CheckoutSheet`
        carries a private copy of the keypad. The two are otherwise byte-identical in
        behaviour (same rows, same pressed state, same delete glyph), so the belief was
        almost true, and the one place they diverged was the part a customer actually sees.
        
        The values below are `CheckoutSheet`'s, matched deliberately rather than
        approximately: 54×60, radius 14, 1.5 border, a 12px dot, and a faint primary wash
        behind a filled box. `pinPromptsAreIdentical.test.ts` compares the two so they
        cannot drift apart again.
      */}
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
  /*
   * Lifted from `CheckoutSheet` so both prompts are the same object on screen. The `gap` is 14
   * there against 16 for the old circles, and the boxes are wide enough that the difference is
   * the correct one — four 54px boxes with 16px gaps overflow a narrow phone.
   */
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

  /* ── The shared header, so it cannot be separated from the keys ─────────────── */
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  headerTitle: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 13,
    letterSpacing: 0.3,
    textTransform: 'uppercase',
  },

  /*
   * ── CIRCULAR KEYS ───────────────────────────────────────────────────────────
   *
   * They were `flex: 1` rounded rectangles, 56 tall with a 16 radius — so each key was as wide as a
   * third of the panel, roughly 100×56. A wide, squat, rounded rectangle is what a calculator looks
   * like. Every tier-one banking app draws a circle, and the reason is not fashion: a circle has no
   * orientation, so a 3×4 grid of them reads as a keypad at a glance, where a grid of wide rectangles
   * reads as a list of buttons.
   *
   * `width` is fixed rather than flexed, which is what makes the circle a circle — a flexed width
   * with a fixed height cannot be one, and `borderRadius: 999` on a rectangle produces a stadium.
   *
   * 76pt across, and that number is the constraint rather than a preference: three keys plus two 18pt
   * gaps is 264pt, inside the 350pt a 390pt-wide phone leaves after the sheet's own 20pt padding, and
   * comfortably clear of the 44pt minimum touch target on both platforms. The row is centred, so the
   * remaining space becomes symmetric margin instead of stretching the keys.
   */
  keypad: { gap: 18, marginTop: 4 },
  /* Dimmed rather than unmounted while a PIN is checked, so the sheet does not resize. */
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
  /* Same footprint as a key, so the bottom row stays aligned with the three above it. */
  keySpacer: { width: 76, height: 76 },
  /*
   * 26pt, up from 23. A larger circle carries a larger numeral; at 23 the digits floated in the
   * middle of a 76pt key and the whole grid looked underset.
   */
  keyText: { fontFamily: 'Outfit_600SemiBold', fontSize: 26 },
});
