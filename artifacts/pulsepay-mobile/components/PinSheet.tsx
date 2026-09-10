import React, { useEffect } from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { usePinDigits } from '@/hooks/usePinDigits';
import { PinKeypad } from './PinKeypad';

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * The transaction PIN, as a bottom sheet over the screen you were already on.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## What this replaces
 *
 * Confirming a PIN was presented two different wrong ways.
 *
 *  1. **A pushed route.** Turning on face unlock navigated to `/(auth)/pin-setup`,
 *     replacing the Security screen entirely. The customer lost sight of the toggle
 *     they had just tapped, and coming back was a separate navigation.
 *
 *  2. **An inline card in the ScrollView.** The face-unlock enrolment rendered
 *     `PinPad` as a card in the middle of the page, so a numeric keypad appeared
 *     wedged between "Face unlock for payments" and "Where you're signed in" — with
 *     the sessions list still visible and scrollable underneath it. It read as a
 *     layout accident rather than a prompt, and nothing indicated the rest of the
 *     screen was inert.
 *
 * Every banking app does this as a sheet over the current context, and for a good
 * reason beyond fashion: a PIN prompt is a modal decision. It needs to be visibly
 * on top of, and clearly attached to, the thing that asked for it.
 *
 * ## Why it wraps PinPad rather than reimplementing it
 *
 * `PinPad` already owns the parts that are easy to get wrong and were previously
 * got wrong — it does not clear the dots the instant the fourth digit is handed
 * over (which made a submitted PIN look untouched and got customers typing it
 * twice), it disables input while a request is in flight, and it renders the error
 * and attempts-left state. None of that should be duplicated.
 *
 * ## The iOS gotcha, inherited from OptionSheet
 *
 * A `Modal` presented while another is still dismissing is silently dropped on iOS.
 * So `onCancel` hands the dismissal to the caller and does not itself trigger
 * anything that opens a second modal. Callers that need to open something after a
 * successful PIN should do it once this sheet has closed.
 */
export function PinSheet({
  visible,
  onDismiss,
  onComplete,
  label,
  subtitle,
  error,
  loading,
  attemptsLeft,
  cancelLabel = 'Cancel',
  testID,
}: {
  visible: boolean;
  onDismiss: () => void;
  onComplete: (pin: string) => void;
  /** What the PIN is authorising. Shown as the sheet's title. */
  label: string;
  /** Optional line of context under the title. */
  subtitle?: string;
  error?: string;
  loading?: boolean;
  attemptsLeft?: number | null;
  cancelLabel?: string;
  testID?: string;
}) {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();

  /*
   * The digits, owned here so the keypad can be a pure display.
   *
   * ── THIS SHEET HAD THE DEAD END ──────────────────────────────────────────────
   *
   * The rejection clear used to be `useEffect(() => { if (error) setPin(''); }, [error])`, which
   * is the exact bug `CheckoutSheet` and then `PinStepUp` were both fixed for and which this
   * third copy kept: a wrong PIN resolves to one constant sentence, so on the SECOND consecutive
   * wrong PIN the string does not change, the effect does not run, and four filled boxes sit
   * there refusing input. Enabling face unlock hung where paying for airtime did not.
   *
   * `usePinDigits` keys it on the attempt instead, and is now the only implementation of the
   * rule. The reasoning is in that hook.
   */
  const { pin, setPin, reset } = usePinDigits({ busy: loading, error });

  useEffect(() => {
    /*
     * Opening starts clean AND re-arms, so a rejection handled just before the sheet closed
     * cannot swallow the reaction to the next one.
     */
    if (visible) reset();
  }, [visible, reset]);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      /*
       * The Android back button closes the sheet rather than being swallowed. Unlike
       * the processing overlay — where a dismissal mid-payment would hide an
       * in-flight request — nothing has been sent yet at this point, so backing out
       * is safe and is the gesture people reach for.
       */
      onRequestClose={onDismiss}
    >
      <View style={styles.overlay}>
        {/* Tapping the dimmed area closes it, which is the gesture people try first. */}
        <Pressable style={styles.overlayFill} onPress={onDismiss} accessibilityLabel="Close" />

        <View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
              paddingBottom: bottomPad + 12,
            },
          ]}
          accessibilityViewIsModal
          testID={testID}
        >
          <View style={styles.grabberRow}>
            <View style={[styles.grabber, { backgroundColor: colors.border }]} />
          </View>

          <View style={[styles.lockTile, { backgroundColor: `${colors.primary}15` }]}>
            <Feather name="lock" size={17} color={colors.primary} />
          </View>

          <Text style={[styles.title, { color: colors.foreground }]}>{label}</Text>
          {subtitle ? (
            <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>{subtitle}</Text>
          ) : null}

          <View style={styles.pad}>
            {/*
              A DRAWN keypad, not `PinPad`.
              
              `PinPad` raises the OS keyboard, which on a sheet anchored to the bottom of the
              window covers the sheet completely — the dots, the title and the reason for the
              request all disappeared behind it, so a customer enabling face unlock was typing
              a PIN they could not see into a prompt they could no longer read.
              
              `KeyboardAvoidingView` cannot fix that here: it translates the sheet up by the
              keyboard's height, and this sheet is shorter than an Android keyboard, so the
              grabber and the cancel link get pushed off the top of the container instead. The
              keypad removes the variable rather than compensating for it. See
              components/PinKeypad.tsx.
              
              `PinPad` remains correct on the FULL-SCREEN PIN steps, where the keyboard has
              room and a real focused input is better for accessibility.
            */}
            <PinKeypad
              value={pin}
              onChange={setPin}
              onComplete={onComplete}
              disabled={loading}
              error={error}
              testIDPrefix="pin-sheet"
            />
          </View>

          {typeof attemptsLeft === 'number' && attemptsLeft > 0 ? (
            <Text style={[styles.attempts, { color: colors.warning }]}>
              {attemptsLeft} {attemptsLeft === 1 ? 'attempt' : 'attempts'} left
            </Text>
          ) : null}

          <TouchableOpacity
            onPress={onDismiss}
            style={styles.cancel}
            accessibilityRole="button"
            disabled={loading}
            testID="pin-sheet-cancel"
          >
            <Text style={[styles.cancelText, { color: colors.mutedForeground }]}>{cancelLabel}</Text>
          </TouchableOpacity>

          <Text style={[styles.reassurance, { color: colors.mutedForeground }]}>
            PulsePay will never ask for your PIN by call, SMS or email.
          </Text>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.45)' },
  overlayFill: { flex: 1 },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingTop: 8,
    alignItems: 'center',
  },
  grabberRow: { alignItems: 'center', paddingBottom: 12 },
  grabber: { width: 38, height: 4, borderRadius: 2 },
  lockTile: {
    width: 40,
    height: 40,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 10,
  },
  title: {
    fontFamily: 'Outfit_600SemiBold',
    fontSize: 16.5,
    textAlign: 'center',
    paddingHorizontal: 8,
  },
  subtitle: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center',
    marginTop: 4,
    paddingHorizontal: 8,
  },
  pad: { alignSelf: 'stretch', marginTop: 14 },
  attempts: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, marginTop: 6 },
  cancel: { paddingVertical: 14, alignItems: 'center', alignSelf: 'stretch' },
  cancelText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  reassurance: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 11.5,
    textAlign: 'center',
    paddingBottom: 4,
  },
});
