import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { usePinDigits } from '@/hooks/usePinDigits';
import { PinKeypad } from './PinKeypad';

interface PinPadProps {
  onComplete: (pin: string) => void;
  label?: string;
  error?: string;
  loading?: boolean;
}

/**
 * A full-screen PIN prompt for CHOOSING a PIN, drawn with the same keypad as everything else.
 *
 * ## What this is
 *
 * The uncontrolled adapter over `PinKeypad`. `PinKeypad` is controlled — the caller owns the
 * digits — which is right for a money prompt that has to clear them when a request comes back,
 * and needless ceremony for the two screens that just want four digits: `pin-setup` and the
 * card-PIN chooser in `card-detail`. So this owns the digits (via `usePinDigits`, the one place
 * the clearing rule lives) and keeps the old `onComplete` / `label` / `error` / `loading` shape.
 *
 * There is no keypad drawn here. The boxes, the keys, the shake, the haptics and the submit
 * delay are all `PinKeypad`'s, so this cannot drift away from the transfer prompt.
 *
 * ## Why it no longer raises the OS keyboard — the eighth report
 *
 * This file used to be a real `TextInput` behind four dots, and its docblock said the OS number
 * pad was "settled and should not flip again", recording that a drawn keypad had been reverted on
 * instruction. That note outlived its own truth and is worth replacing rather than deleting,
 * because it misled a later reading of this component.
 *
 * What happened in between is that the drawn keypad became the standard everywhere else, on
 * instruction, over seven reports — see `pinPromptsAreIdentical.test.ts`, which lists them. The
 * sixth was *"use the one thats on transfer for all pin on the platform"*. Each round moved the
 * money prompts and left this file alone on the grounds that CHOOSING a secret is a form field
 * rather than an authorisation, so the OS keyboard was still defensible here.
 *
 * That distinction is invisible to the person holding the phone, and the card-PIN flow is where
 * it broke down completely: choose a card PIN (OS keyboard), re-type it (OS keyboard), then
 * authorise with the transaction PIN (drawn keypad). Two different keypads in three consecutive
 * screens of ONE flow. Reported as *"use the keyboard thats on transfer the normal key"*.
 *
 * The original argument for the OS keyboard was that a real focused input is better for
 * accessibility and for password managers. Neither half survives: no password manager fills a
 * 4-digit PIN, and every key in `PinKeypad` carries an `accessibilityRole` and a label. Against
 * that, the OS keyboard puts a clipboard button — with clipboard HISTORY on Samsung — a mic and
 * an emoji picker directly beside a PIN being typed, and it took ~45% of the screen to collect
 * four digits on the device this was reported from.
 *
 * The dots are gone with the input: `PinKeypad` draws 54×60 boxes, which is what the transfer
 * sheet has always drawn. Matching them was the whole point.
 */
export function PinPad({ onComplete, label = 'Enter your PIN', error, loading }: PinPadProps) {
  const colors = useColors();
  const { pin, setPin } = usePinDigits({ busy: loading, error });

  return (
    <View style={styles.container}>
      {label ? <Text style={[styles.label, { color: colors.foreground }]}>{label}</Text> : null}
      <PinKeypad
        value={pin}
        onChange={setPin}
        onComplete={onComplete}
        disabled={loading}
        error={error}
        /*
         * A distinct prefix, so a test that means "the PIN being chosen" cannot accidentally
         * match the transaction-PIN prompt that follows it in the card-PIN flow.
         */
        testIDPrefix="pin-choose"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    gap: 18,
    paddingVertical: 8,
  },
  label: {
    fontFamily: 'Outfit_600SemiBold',
    fontSize: 18,
    textAlign: 'center',
  },
});
