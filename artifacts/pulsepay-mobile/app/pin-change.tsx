import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { useAuth } from '@/context/AuthContext';
import { api, ApiError } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';

type Mode = 'change' | 'reset';
type Step = 'current' | 'codes' | 'newPin';

interface ChangeCodes { maskedEmail: string; smsRequired: boolean; maskedPhone: string | null }

const RESEND_SECONDS = 60;

/**
 * Change or reset the transaction PIN, laid out like Kuda's: labelled fields, a resend countdown,
 * and one button at the bottom.
 *
 * Change: current PIN, then the codes we send by email and SMS, then the new PIN.
 * Reset (forgot the PIN): the code we email, then the new PIN.
 */
export default function PinChangeScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { verifyPin, refreshUser } = useAuth();
  const params = useLocalSearchParams<{ mode?: string }>();
  const mode: Mode = params.mode === 'reset' ? 'reset' : 'change';

  const [step, setStep] = useState<Step>(mode === 'reset' ? 'codes' : 'current');
  const [currentPin, setCurrentPin] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [smsCode, setSmsCode] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [codes, setCodes] = useState<ChangeCodes | null>(null);
  const [countdown, setCountdown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (countdown <= 0) return;
    const t = setTimeout(() => setCountdown((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [countdown]);

  const sendCodes = async () => {
    setError('');
    setBusy(true);
    try {
      if (mode === 'reset') {
        const res = await api.post<{ maskedEmail?: string }>('/api/pin/reset-request', {});
        setCodes({ maskedEmail: res.maskedEmail ?? 'your email', smsRequired: false, maskedPhone: null });
      } else {
        setCodes(await api.post<ChangeCodes>('/api/pin/change-codes', {}));
      }
      setCountdown(RESEND_SECONDS);
    } catch (e) {
      setError(toUserMessage(e, 'auth'));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (mode === 'reset') void sendCodes();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const next = async () => {
    setError('');
    if (step === 'current') {
      setBusy(true);
      try {
        const result = await verifyPin(currentPin);
        if (!result.valid) {
          setCurrentPin('');
          setError(
            result.attemptsLeft !== undefined && !result.locked
              ? `That PIN is not right. ${result.attemptsLeft} attempt${result.attemptsLeft === 1 ? '' : 's'} left.`
              : (result.message ?? 'That PIN is not right.'),
          );
          return;
        }
      } finally {
        setBusy(false);
      }
      setStep('codes');
      void sendCodes();
      return;
    }
    if (step === 'codes') {
      setStep('newPin');
      return;
    }
    // Save
    if (newPin !== confirmPin) { setError('The two PINs do not match.'); return; }
    if (mode === 'change' && newPin === currentPin) { setError('Choose a PIN different from your current one.'); return; }
    setBusy(true);
    try {
      const res =
        mode === 'reset'
          ? await api.post<{ transferHoldMessage?: string }>('/api/pin/reset-verify', { otp: emailCode, newPin })
          : await api.post<{ transferHoldMessage?: string }>('/api/user/pin/set', {
              pin: newPin,
              oldPin: currentPin,
              emailCode,
              ...(smsCode ? { smsCode } : {}),
            });
      await refreshUser();
      router.replace({ pathname: '/(auth)/pin-done', params: { changed: '1', holdMessage: res.transferHoldMessage ?? '', returnToTransaction: '0' } });
    } catch (e) {
      const code = e instanceof ApiError ? e.code ?? '' : '';
      setError(toUserMessage(e, 'auth'));
      if (code === 'WRONG_PIN' || code === 'OLD_PIN_REQUIRED') { setCurrentPin(''); setStep('current'); }
      else if (mode === 'reset' || code === 'CHANGE_CODES_REQUIRED' || /^(EMAIL|SMS)_CODE_/.test(code)) setStep('codes');
    } finally {
      setBusy(false);
    }
  };

  const ready =
    step === 'current'
      ? currentPin.length === 4
      : step === 'codes'
        ? !!codes && emailCode.length === 6 && (!codes.smsRequired || smsCode.length === 6)
        : newPin.length === 4 && confirmPin.length === 4;

  const lede =
    mode === 'reset' && step === 'codes'
      ? 'To reset your transaction PIN, you need to verify with a verification code.'
      : step === 'codes'
        ? 'To change your PIN, enter the codes we sent you.'
        : "Your 4-digit transaction PIN secures your transactions. Don't share it with anyone.";

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title={mode === 'reset' ? 'Reset Transaction PIN' : 'Transaction PIN'} />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={[styles.lede, { color: colors.foreground }]}>{lede}</Text>

        {step === 'current' ? (
          <SecretField label="Current Pin" value={currentPin} onChange={setCurrentPin} length={4} testID="pin-change-current" />
        ) : null}

        {step === 'codes' ? (
          <>
            <SecretField
              label={`Verification Code${codes ? ` · sent to ${codes.maskedEmail}` : ''}`}
              value={emailCode}
              onChange={setEmailCode}
              length={6}
              testID="pin-change-email-code"
            />
            {codes?.smsRequired ? (
              <SecretField
                label={`SMS Code${codes.maskedPhone ? ` · sent to ${codes.maskedPhone}` : ''}`}
                value={smsCode}
                onChange={setSmsCode}
                length={6}
                testID="pin-change-sms-code"
              />
            ) : null}
            {countdown > 0 ? (
              <Text style={[styles.resend, { color: colors.foreground }]}>
                Resending in <Text style={{ color: colors.primary }}>{countdown}s</Text>
              </Text>
            ) : (
              <TouchableOpacity onPress={() => void sendCodes()} disabled={busy} accessibilityRole="button">
                <Text style={[styles.resend, { color: colors.primary }]}>Resend code</Text>
              </TouchableOpacity>
            )}
          </>
        ) : null}

        {step === 'newPin' ? (
          <>
            <SecretField label="New Pin" value={newPin} onChange={setNewPin} length={4} testID="pin-change-new" />
            <SecretField label="Confirm New Pin" value={confirmPin} onChange={setConfirmPin} length={4} testID="pin-change-confirm" />
          </>
        ) : null}

        {error ? <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text> : null}
      </ScrollView>
      <View style={[styles.footer, { paddingBottom: bottomPad + 16 }]}>
        <Button
          title={step === 'newPin' ? 'Save' : 'Next'}
          onPress={() => void next()}
          disabled={!ready || busy}
          loading={busy}
          size="lg"
          testID="pin-change-submit"
        />
      </View>
    </View>
  );
}

function SecretField({
  label,
  value,
  onChange,
  length,
  testID,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  length: number;
  testID: string;
}) {
  const colors = useColors();
  const [shown, setShown] = useState(false);
  return (
    <View style={styles.field}>
      <Text style={[styles.label, { color: colors.foreground }]}>{label}</Text>
      <View style={[styles.inputWrap, { backgroundColor: colors.card }]}>
        <TextInput
          value={value}
          onChangeText={(t) => onChange(t.replace(/\D/g, '').slice(0, length))}
          keyboardType="number-pad"
          secureTextEntry={!shown}
          maxLength={length}
          placeholder={'•'.repeat(length)}
          placeholderTextColor={colors.mutedForeground}
          style={[styles.input, { color: colors.foreground }]}
          testID={testID}
        />
        <TouchableOpacity onPress={() => setShown((v) => !v)} hitSlop={10} accessibilityLabel={shown ? 'Hide' : 'Show'}>
          <Feather name={shown ? 'eye' : 'eye-off'} size={20} color={colors.mutedForeground} />
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 12, gap: 22 },
  lede: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 16, lineHeight: 23 },
  field: { gap: 8 },
  label: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  inputWrap: { flexDirection: 'row', alignItems: 'center', borderRadius: 8, paddingHorizontal: 16, height: 56 },
  input: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  resend: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14, textAlign: 'center' },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  footer: { paddingHorizontal: 20, paddingTop: 8 },
});
