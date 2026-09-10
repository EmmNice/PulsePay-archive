import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { api, ApiError } from '@/lib/api';
import { PinPad } from '@/components/PinPad';
import { Banner } from '@/components/StateViews';
import { useAuth } from '@/context/AuthContext';
import { toUserMessage } from '@/lib/errors';
import { describePinWeakness } from '@/lib/pinPolicy';

type Step = 'current' | 'enter' | 'confirm';

interface PinSetResponse {
  success: boolean;
  hasPin: boolean;
  message?: string;
  /** Present when replacing an existing PIN: money-out pauses for 12 hours. */
  transferHoldUntil?: string;
  transferHoldMessage?: string;
}

/**
 * Create or change the 4-digit transaction PIN.
 *
 * Two problems this fixes.
 *
 * First, the change path was broken. The screen only ever posted `{ pin }`, but the
 * server requires the current PIN when one already exists, so any attempt to change
 * a PIN failed with `OLD_PIN_REQUIRED` and the customer saw a bare error with no way
 * forward. `mode=change` now collects the current PIN first.
 *
 * Second, changing a PIN applies a 12-hour hold on outgoing money — a deliberate
 * anti-takeover measure, since a PIN change is exactly what an attacker does after
 * stealing a session. The response says so and the screen discarded it, so a
 * customer would change their PIN and then find transfers refused with no idea why.
 * It is now stated before they commit and confirmed afterwards.
 */
export default function PinSetupScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { refreshUser } = useAuth();
  const params = useLocalSearchParams<{ mode?: string }>();

  const isChange = params.mode === 'change';

  const [step, setStep] = useState<Step>(isChange ? 'current' : 'enter');
  const [currentPin, setCurrentPin] = useState('');
  const [firstPin, setFirstPin] = useState('');
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const [loading, setLoading] = useState(false);
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);

  const reset = (message: string) => {
    setError(message);
    setFirstPin('');
    setStep(isChange ? 'current' : 'enter');
    setCurrentPin('');
  };

  const submit = async (pin: string) => {
    setError('');
    setLoading(true);
    try {
      const result = await api.post<PinSetResponse>('/api/user/pin/set', {
        pin,
        ...(isChange && currentPin ? { oldPin: currentPin } : {}),
      });
      await refreshUser();

      router.replace({
        pathname: '/(auth)/pin-done',
        params: {
          changed: isChange ? '1' : '0',
          holdMessage: result.transferHoldMessage ?? '',
        },
      });
    } catch (err) {
      if (err instanceof ApiError) {
        const data = (err.data ?? {}) as Record<string, unknown>;

        if (err.code === 'OLD_PIN_REQUIRED') {
          setStep('current');
          setCurrentPin('');
          setFirstPin('');
          setError('Enter your current PIN to change it.');
          setLoading(false);
          return;
        }
        if (err.code === 'WRONG_PIN') {
          const left = typeof data.attemptsLeft === 'number' ? data.attemptsLeft : null;
          setAttemptsLeft(left);
          setStep('current');
          setCurrentPin('');
          setFirstPin('');
          setError(
            left && left > 0
              ? `That current PIN is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`
              : 'That current PIN is not right.',
          );
          setLoading(false);
          return;
        }
        if (err.code === 'ACCOUNT_LOCKED') {
          reset(toUserMessage(err, 'auth'));
          setLoading(false);
          return;
        }
      }
      reset(toUserMessage(err, 'auth'));
    } finally {
      setLoading(false);
    }
  };

  const handlePin = async (pin: string) => {
    if (step === 'current') {
      setCurrentPin(pin);
      setError('');
      setStep('enter');
      return;
    }

    if (step === 'enter') {
      if (!/^\d{4}$/.test(pin)) {
        setError('Your PIN must be exactly 4 digits.');
        return;
      }
      /*
       * The server accepts any four digits — there is no weak-PIN rule on the
       * backend at all. Rather than silently allowing 1234 or 0000 on the single
       * credential that authorises every payment, warn here. It stays a warning
       * rather than a block: refusing a PIN the server would accept would be this
       * client inventing a rule the web client does not have, and a customer who
       * genuinely wants those digits should not be locked out of the product.
       */
      const weakness = describePinWeakness(pin);
      setWarning(weakness ?? '');

      if (isChange && pin === currentPin) {
        setError('Choose a PIN different from your current one.');
        return;
      }

      setFirstPin(pin);
      setError('');
      setStep('confirm');
      return;
    }

    if (pin !== firstPin) {
      reset('Those PINs do not match. Start again.');
      return;
    }
    await submit(pin);
  };

  const title = isChange ? 'Change your PIN' : 'Set your transaction PIN';
  const subtitle =
    step === 'current'
      ? 'Enter your current 4-digit PIN'
      : step === 'enter'
        ? 'Choose a 4-digit PIN to authorise payments'
        : 'Re-enter your new PIN to confirm';

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: colors.background,
          paddingTop: insets.top + 40,
          paddingBottom: insets.bottom + 32,
        },
      ]}
    >
      {/*
        ── THE COPY SCROLLS; THE KEYPAD NEVER DOES ──────────────────────────────────
        
        This screen had no scroll region at all, which was survivable only while `PinPad` was four
        14px dots over a hidden input — about 60pt including its label. It now draws the shared
        keypad, which is ~480pt: four 76pt rows with 18pt gaps, plus the 60pt boxes.
        
        Add that to this screen's worst case — 87pt of top inset and padding, a 26pt title, a
        subtitle, the 12-hour pause Banner on a PIN CHANGE, the weak-PIN warning, the
        one-attempt-left Banner, and 66pt of bottom inset — and the content is around 890pt on a
        device with roughly 850 to work with. Without a ScrollView that overflow is not scrollable,
        it is CLIPPED, and what gets clipped is the bottom of the keypad: the `['', '0', 'del']`
        row. A PIN containing a zero could not be typed and there would be no way to delete a
        mistake, on the screen that sets the PIN in the first place.
        
        That is not hypothetical — it is the fourth entry in `pinPromptsAreIdentical.test.ts`, where
        a fixed bottom padding hid the same row behind the tab bar and locked people out.
        
        So the region that yields is the explanatory text, and the control stays put. Same ordering
        `PinStepUp` uses and for the same reason: when there is not enough room, what gives must be
        the words the customer has already read, never the thing they are trying to press.
      */}
      <ScrollView
        style={styles.copyScroll}
        contentContainerStyle={styles.copyContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={[styles.title, { color: colors.foreground }]}>{title}</Text>
        <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>{subtitle}</Text>

        {isChange && step === 'current' ? (
          <Banner
            tone="warning"
            title="Outgoing payments pause for 12 hours"
            message="Changing your PIN pauses transfers for 12 hours. This protects you if someone else ever gets into your account."
          />
        ) : null}

        {warning && step === 'confirm' ? (
          <Banner tone="warning" message={warning} />
        ) : null}

        {attemptsLeft !== null && attemptsLeft <= 1 && step === 'current' ? (
          <Banner
            tone="error"
            message="One more wrong attempt will pause outgoing payments for 24 hours."
          />
        ) : null}
      </ScrollView>

      <View style={styles.padContainer}>
        <PinPad
          key={step}
          label={
            step === 'current'
              ? 'Current PIN'
              : step === 'enter'
                ? 'New PIN'
                : 'Confirm PIN'
          }
          onComplete={handlePin}
          error={error}
          loading={loading}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, paddingHorizontal: 24, gap: 14, alignItems: 'center' },
  /*
   * `flexShrink: 1` with no `flexGrow`, so the copy takes only the height it needs on a tall phone
   * and is the first thing to give on a short one. `flexGrow: 1` here would push the keypad to the
   * bottom edge even when there is room to spare, which is a different screen from the one that was
   * designed.
   */
  copyScroll: { flexGrow: 0, flexShrink: 1, width: '100%' },
  copyContent: { gap: 14, alignItems: 'center' },
  title: {
    fontFamily: 'Outfit_700Bold',
    fontSize: 26,
    letterSpacing: -0.5,
    textAlign: 'center',
  },
  subtitle: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 15,
    textAlign: 'center',
    lineHeight: 22,
  },
  /* `flexShrink: 0`, so the keypad keeps its full height and the copy above is what yields. */
  padContainer: { width: '100%', marginTop: 16, flexShrink: 0 },
});
