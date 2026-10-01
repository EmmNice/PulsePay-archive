import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { api, ApiError } from '@/lib/api';
import { PinPad } from '@/components/PinPad';
import { Banner } from '@/components/StateViews';
import { useAuth } from '@/context/AuthContext';
import { toUserMessage } from '@/lib/errors';
import { describePinWeakness } from '@/lib/pinPolicy';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';

type Step = 'password' | 'current' | 'enter' | 'confirm';

interface PinSetResponse {
  success: boolean;
  hasPin: boolean;
  message?: string;
  transferHoldUntil?: string;
  transferHoldMessage?: string;
}

export default function PinSetupScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { refreshUser, logout } = useAuth();
  const params = useLocalSearchParams<{ mode?: string; required?: string }>();

  const isChange = params.mode === 'change';
  /** Sent here by the app's PIN gate: there is no way into the app until a PIN is set. */
  const isRequired = params.required === '1';

  /*
   * Setting a PIN with no current PIN to prove — a first PIN, or after a forced reset — needs the
   * account password. The PIN authorises every payment, so a signed-in session alone must not be able
   * to choose it. The password is asked for FIRST so a wrong one cannot cost the customer a PIN they
   * have just typed twice.
   */
  const firstStep: Step = isChange ? 'current' : 'password';

  const [step, setStep] = useState<Step>(firstStep);
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  /** A PIN already chosen and confirmed, waiting on a password the server asked for afterwards. */
  const [pendingPin, setPendingPin] = useState('');
  const [currentPin, setCurrentPin] = useState('');
  const [firstPin, setFirstPin] = useState('');
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const [loading, setLoading] = useState(false);
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);

  const reset = (message: string) => {
    setError(message);
    setFirstPin('');
    setStep(isChange ? 'current' : password ? 'enter' : 'password');
    setCurrentPin('');
  };

  const askForPassword = (message: string, pinToKeep: string) => {
    setPassword('');
    setPasswordError(message);
    setPendingPin(pinToKeep);
    setStep('password');
  };

  const submit = async (pin: string) => {
    setError('');
    setLoading(true);
    try {
      const result = await api.post<PinSetResponse>('/api/user/pin/set', {
        pin,
        ...(isChange && currentPin ? { oldPin: currentPin } : {}),
        ...(password ? { password } : {}),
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

        if (err.code === 'PASSWORD_REQUIRED') {
          // A change of a PIN that was force-reset: the server wants the password, not the old PIN.
          askForPassword('Enter your account password to confirm it is you.', pin);
          setLoading(false);
          return;
        }
        if (err.code === 'WRONG_PASSWORD') {
          askForPassword('That password is not right. Try again.', pin);
          setLoading(false);
          return;
        }
        if (err.code === 'PIN_SET_EMAIL_CODE_REQUIRED') {
          reset(
            'This account signs in without a password, so we need to confirm it is you another way. ' +
              'Contact support from the Help screen and we will help you set your PIN.',
          );
          setLoading(false);
          return;
        }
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

  const confirmPassword = async () => {
    if (!password) {
      setPasswordError('Enter your account password.');
      return;
    }
    setPasswordError('');
    if (pendingPin) {
      const pin = pendingPin;
      setPendingPin('');
      await submit(pin);
      return;
    }
    setStep('enter');
  };

  const title = isChange ? 'Change your PIN' : 'Set your transaction PIN';
  const subtitle =
    step === 'password'
      ? 'Your PIN authorises every payment, so confirm it is you first.'
      : step === 'current'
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
      {}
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

      {step === 'password' ? (
        <View style={styles.passwordContainer}>
          <FormInput
            label="Account password"
            placeholder="••••••••"
            value={password}
            onChangeText={(v) => {
              setPassword(v);
              if (passwordError) setPasswordError('');
            }}
            secureTextEntry
            autoComplete="current-password"
            autoFocus
            error={passwordError || undefined}
            leftIcon={<Feather name="lock" size={16} color={colors.mutedForeground} />}
            onSubmitEditing={confirmPassword}
            returnKeyType="next"
            testID="input-pin-setup-password"
          />
          <Button
            title={pendingPin ? 'Confirm and set PIN' : 'Continue'}
            onPress={confirmPassword}
            loading={loading}
            disabled={loading || !password}
            size="lg"
            testID="button-pin-setup-password"
          />
          <TouchableOpacity
            onPress={() => router.push('/(auth)/forgot-password')}
            hitSlop={8}
            style={styles.linkRow}
          >
            <Text style={[styles.link, { color: colors.primary }]}>Forgot password?</Text>
          </TouchableOpacity>
        </View>
      ) : (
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
      )}

      {isRequired ? (
        /*
         * No back button into the app: there is nothing usable there without a PIN. Signing out is
         * the way to leave, so the customer is never stuck on this screen.
         */
        <TouchableOpacity
          onPress={async () => {
            await logout();
            router.replace('/(auth)/login');
          }}
          hitSlop={8}
          style={styles.linkRow}
          testID="button-pin-setup-sign-out"
        >
          <Text style={[styles.link, { color: colors.mutedForeground }]}>Sign out</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, paddingHorizontal: 24, gap: 14, alignItems: 'center' },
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
  padContainer: { width: '100%', marginTop: 16, flexShrink: 0 },
  passwordContainer: { width: '100%', marginTop: 16, gap: 14 },
  linkRow: { alignSelf: 'center', paddingVertical: 8 },
  link: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});
