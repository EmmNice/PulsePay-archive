/**
 * The one amount field.
 *
 * ## Why this exists
 *
 * `lib/amountInput.ts` has held a careful, well-tested formatter for a while —
 * `sanitiseAmountInput`, `groupAmountInput`, `parseAmountInput` — and exactly ONE screen used
 * it (`add-money`). Everywhere else hand-rolled its own field:
 *
 *     onChangeText={(t) => setAmount(t.replace(/[^0-9]/g, ''))}     // airtime
 *
 * So Buy Airtime displayed a raw `20000` while the auto-renew card directly beneath it read
 * "₦20,000.00" — the same number, two formats, one screen. Grouping is not decoration on a
 * money field: `20000` and `200000` differ by one character in the middle of a run of zeros,
 * which is precisely where the eye does not count.
 *
 * A component rather than a hook, because the three things that go wrong are all rendering
 * concerns: the grouped display, the caret, and the words preview. A hook would hand each
 * caller the pieces and let them assemble the field differently, which is the situation this
 * replaces.
 *
 * ## The state contract
 *
 * The caller owns a CLEAN string — digits and at most one dot, no separators — and gets the
 * parsed number alongside it:
 *
 *     const [amount, setAmount] = useState('');
 *     <CurrencyInput value={amount} onChangeValue={setAmount} onChangeNumber={setAmountNum} />
 *
 * Clean string rather than `number` as the source of truth, deliberately. A number cannot
 * represent "1500." — the instant after the customer presses the decimal point — so a
 * number-backed field either deletes the dot they just typed or has to keep a shadow string
 * anyway. `onChangeNumber` gives the payload value, `null` while there is nothing usable, so a
 * caller testing `if (!amount)` cannot confuse ₦0 with an empty field.
 *
 * ## Caret handling
 *
 * There is deliberately no `selection` prop. Controlling the caret while re-formatting is how
 * React Native fields end up jumping to position 0 on Android, and `groupAmountInput` is built
 * to avoid needing it: it preserves a trailing dot and single-digit decimals exactly as typed,
 * so the displayed string only ever grows at a separator boundary and the caret stays at the
 * end where the customer is typing. Editing mid-string is rare on a numeric keypad and the
 * platform's own behaviour handles it better than a re-derived offset would.
 */
import React, { memo, useCallback } from 'react';
import { StyleSheet, Text, TextInput, View, type TextInputProps } from 'react-native';
import { amountToWords } from '@workspace/statement-period';

import { useColors } from '@/hooks/useColors';
import { groupAmountInput, parseAmountInput, sanitiseAmountInput } from '@/lib/amountInput';

export interface CurrencyInputProps
  extends Omit<TextInputProps, 'value' | 'onChangeText' | 'keyboardType'> {
  /** The CLEAN value: digits and at most one dot. Never a grouped string. */
  value: string;
  /** The new clean value. Store this. */
  onChangeValue: (clean: string) => void;
  /** The parsed number, or null when there is nothing usable yet. For the payload. */
  onChangeNumber?: (amount: number | null) => void;
  /**
   * Show the spelled-out amount under the field.
   *
   * On by default. It is the whole reason the digits cannot be misread, and the cost is one
   * muted line — see the note on `words` below for the one case where it is worth turning off.
   */
  showWords?: boolean;
  /** Render the currency prefix inside the field. On by default. */
  showSymbol?: boolean;
  /**
   * Which currency the field is denominated in. Naira by default.
   *
   * This exists because two screens are genuinely not in naira — withdrawing from a USD card,
   * and setting a USD card's spending limit — and the rollout stalled on them rather than
   * mislabel a dollar figure. `amountToWords` spells naira and kobo specifically ("Twenty
   * thousand naira"), so `USD` suppresses the words preview instead of printing a sentence
   * that names the wrong currency. The grouping, the single-dot sanitiser and the tabular
   * figures — which are the reasons this component exists — apply either way.
   */
  currency?: 'NGN' | 'USD';
  /** Visual weight. `hero` is the large single-purpose amount field on a transfer screen. */
  size?: 'default' | 'hero';
  /** A message to show in place of the words preview. */
  error?: string;
}

export const CurrencyInput = memo(function CurrencyInput({
  value,
  onChangeValue,
  onChangeNumber,
  showWords = true,
  showSymbol = true,
  currency = 'NGN',
  size = 'default',
  error,
  style,
  placeholder = '0.00',
  testID,
  ...rest
}: CurrencyInputProps) {
  const colors = useColors();

  const handleChange = useCallback(
    (raw: string) => {
      /*
       * Sanitise, then hand out both shapes.
       *
       * `sanitiseAmountInput` is what makes a PASTE safe: "₦20,000.00" from a WhatsApp message
       * becomes "20000.00" rather than being stripped to nothing by a naive
       * `replace(/[^0-9]/g, '')`, which is what the hand-rolled fields did — so pasting a
       * formatted figure silently dropped the decimal point and multiplied the amount by 100.
       */
      const clean = sanitiseAmountInput(raw);
      onChangeValue(clean);
      onChangeNumber?.(parseAmountInput(clean));
    },
    [onChangeValue, onChangeNumber],
  );

  /*
   * The words, from the parsed number rather than the string, so "1500." and "1500" read the
   * same. Null while there is nothing worth saying — an empty field, a zero, a paste too large
   * to spell — and null renders NOTHING rather than a placeholder, because a preview reading
   * "Zero naira" under a field being typed into looks like a stuck control.
   */
  /*
   * Naira only. `amountToWords` names naira and kobo in the sentence it builds, so spelling a
   * dollar amount with it would read "Twenty thousand naira" under a field the customer is
   * typing dollars into — worse than no preview, because it is a confident wrong answer about
   * which currency is leaving.
   */
  const words = showWords && currency === 'NGN' ? amountToWords(parseAmountInput(value)) : null;

  const hero = size === 'hero';

  return (
    <View style={styles.root}>
      <View
        style={[
          styles.field,
          hero ? styles.fieldHero : styles.fieldDefault,
          { borderColor: error ? colors.destructive : colors.border, backgroundColor: colors.card },
          style as object,
        ]}
      >
        {showSymbol ? (
          <Text
            style={[
              hero ? styles.symbolHero : styles.symbol,
              /* Muted until there is something to qualify, so an empty field reads as empty. */
              { color: value ? colors.foreground : colors.mutedForeground },
            ]}
          >
            {currency === 'USD' ? '$' : '₦'}
          </Text>
        ) : null}
        <TextInput
          {...rest}
          /*
           * The GROUPED string is displayed; the clean one is stored. This is the whole point:
           * `groupAmountInput` re-derives the separators on every keystroke, so 2 → 20 → 200 →
           * 2,000 happens as the digits arrive rather than on blur.
           */
          value={groupAmountInput(value)}
          onChangeText={handleChange}
          /*
           * `decimal-pad`, not `numeric`: `numeric` offers a minus sign and a comma on some
           * Android keyboards, and a customer typing their own separator into a field that
           * adds them produces "2,,000".
           */
          keyboardType="decimal-pad"
          placeholder={placeholder}
          placeholderTextColor={colors.mutedForeground}
          style={[hero ? styles.inputHero : styles.input, { color: colors.foreground }]}
          testID={testID}
          accessibilityLabel={rest.accessibilityLabel ?? 'Amount'}
          /*
           * The spelled-out amount is announced as the field's VALUE, so a screen-reader user
           * gets the same protection against a misread digit that a sighted user gets from the
           * preview line — rather than hearing "two zero zero zero zero".
           */
          accessibilityValue={words ? { text: words } : undefined}
        />
      </View>

      {/*
        One line below the field: the error if there is one, otherwise the words.
        
        Never both, and the error wins. Two messages under a money field compete for the glance
        that is supposed to catch the typo, and "Twenty thousand naira" sitting under
        "Insufficient balance" reads as confirmation of the amount rather than a problem with it.
      */}
      {error ? (
        <Text style={[styles.hint, { color: colors.destructive }]} testID={testID ? `${testID}-error` : undefined}>
          {error}
        </Text>
      ) : words ? (
        <Text
          style={[styles.hint, { color: colors.mutedForeground }]}
          numberOfLines={2}
          testID={testID ? `${testID}-words` : undefined}
        >
          {words}
        </Text>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: { gap: 6 },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
  },
  fieldDefault: { paddingHorizontal: 14, height: 54, gap: 8 },
  /* The hero variant is the only thing on its row, so it gets height and no chrome to compete. */
  fieldHero: { paddingHorizontal: 16, height: 68, gap: 10 },
  symbol:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  symbolHero:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 30 },
  input: {
    flex: 1,
    fontFamily: 'Outfit_600SemiBold',
    fontSize: 19,
    padding: 0,
    /*
     * Tabular figures, so the digits do not shift horizontally as separators are inserted.
     * Without it the whole number jitters left and right while the customer types, which is
     * exactly the moment they are trying to read it.
     */
    fontVariant: ['tabular-nums'],
  },
  inputHero: {
    flex: 1,
    fontFamily: 'Outfit_700Bold',
    fontSize: 32,
    letterSpacing: -0.5,
    padding: 0,
    fontVariant: ['tabular-nums'],
  },
  hint: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12.5,
    lineHeight: 17,
    paddingHorizontal: 2,
  },
});
