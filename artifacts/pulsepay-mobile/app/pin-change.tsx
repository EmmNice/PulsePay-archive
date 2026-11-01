import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';
import { useSecureScreen } from '@/lib/secureScreen';

type Via = 'sms' | 'email';
type Step = 'choose' | 'code' | 'newPin';

const RESEND_SECONDS = 60;

/**
 * Reset the transaction PIN, as on Kuda: choose SMS or email, enter the code we send, then set
 * and confirm the new PIN. One flow whether the customer forgot the PIN or just wants a new one.
 */
export default function PinChangeScreen() {
  useSecureScreen('pin-change');
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { refreshUser } = useAuth();

  const options = useQuery({
    queryKey: ['pin-reset-options'],
    queryFn: () => api.get<{ email: boolean; sms: boolean }>('/api/pin/reset-options'),
    retry: 1,
  });

  const [step, setStep] = useState<Step>('choose');
  const [via, setVia] = useState<Via>('email');
  const [sentTo, setSentTo] = useState('');
  const [code, setCode] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [countdown, setCountdown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (countdown <= 0) return;
    const t = setTimeout(() => setCountdown((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [countdown]);

  const send = async (how: Via) => {
    setError('');
    setBusy(true);
    try {
      const res = await api.post<{ masked?: string }>('/api/pin/reset-request', { via: how });
      setVia(how);
      setSentTo(res.masked ?? (how === 'sms' ? 'your phone' : 'your email'));
      setCode('');
      setCountdown(RESEND_SECONDS);
      setStep('code');
    } catch (e) {
      setError(toUserMessage(e, 'auth'));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setError('');
    if (newPin !== confirmPin) { setError('The two PINs do not match.'); return; }
    setBusy(true);
    try {
      const res = await api.post<{ transferHoldMessage?: string }>('/api/pin/reset-verify', { otp: code, newPin, via });
      await refreshUser();
      router.replace({ pathname: '/(auth)/pin-done', params: { changed: '1', holdMessage: res.transferHoldMessage ?? '', returnToTransaction: '0' } });
    } catch (e) {
      setError(toUserMessage(e, 'auth'));
      setStep('code');
    } finally {
      setBusy(false);
    }
  };

  const channels: Array<{ via: Via; icon: keyof typeof Feather.glyphMap; label: string; on: boolean }> = [
    { via: 'sms', icon: 'smartphone', label: 'Send via SMS', on: !!options.data?.sms },
    { via: 'email', icon: 'mail', label: 'Send via Email', on: options.data?.email !== false },
  ];

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title={step === 'newPin' ? 'Transaction PIN' : 'Reset Transaction PIN'} />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {step === 'choose' ? (
          <>
            <Text style={[styles.lede, { color: colors.foreground }]}>
              To reset your transaction PIN, you&apos;ll need to verify with a verification code.
            </Text>
            <Text style={[styles.lede, { color: colors.foreground, marginTop: 8 }]}>Choose how you want to get the code.</Text>
            {channels.filter((c) => c.on).map((c) => (
              <TouchableOpacity
                key={c.via}
                style={styles.channel}
                onPress={() => void send(c.via)}
                disabled={busy}
                accessibilityRole="button"
                testID={`pin-reset-${c.via}`}
              >
                <View style={[styles.channelIcon, { backgroundColor: colors.card }]}>
                  <Feather name={c.icon} size={18} color={colors.foreground} />
                </View>
                <Text style={[styles.channelText, { color: colors.foreground }]}>{c.label}</Text>
                <Feather name="chevron-right" size={20} color={colors.mutedForeground} />
              </TouchableOpacity>
            ))}
          </>
        ) : null}

        {step === 'code' ? (
          <>
            <Text style={[styles.lede, { color: colors.foreground }]}>
              Enter the 6-digit code we sent to {sentTo}.
            </Text>
            <SecretField label="Verification Code" value={code} onChange={setCode} length={6} testID="pin-reset-code" />
            {countdown > 0 ? (
              <Text style={[styles.resend, { color: colors.foreground }]}>
                Resending in <Text style={{ color: colors.primary }}>{countdown}s</Text>
              </Text>
            ) : (
              <TouchableOpacity onPress={() => void send(via)} disabled={busy} accessibilityRole="button">
                <Text style={[styles.resend, { color: colors.primary }]}>Resend code</Text>
              </TouchableOpacity>
            )}
          </>
        ) : null}

        {step === 'newPin' ? (
          <>
            <Text style={[styles.lede, { color: colors.foreground }]}>
              Your 4-digit transaction PIN secures your transactions. Don&apos;t share it with anyone.
            </Text>
            <SecretField label="New Pin" value={newPin} onChange={setNewPin} length={4} testID="pin-change-new" />
            <SecretField label="Confirm New Pin" value={confirmPin} onChange={setConfirmPin} length={4} testID="pin-change-confirm" />
          </>
        ) : null}

        {error ? <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text> : null}
      </ScrollView>
      {step !== 'choose' ? (
        <View style={[styles.footer, { paddingBottom: bottomPad + 16 }]}>
          <Button
            title={step === 'newPin' ? 'Save' : 'Next'}
            onPress={() => (step === 'code' ? setStep('newPin') : void save())}
            disabled={busy || (step === 'code' ? code.length !== 6 : newPin.length !== 4 || confirmPin.length !== 4)}
            loading={busy}
            size="lg"
            testID="pin-change-submit"
          />
        </View>
      ) : null}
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
  content: { paddingHorizontal: 20, paddingTop: 12, gap: 18 },
  lede: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 16, lineHeight: 23 },
  channel: { flexDirection: 'row', alignItems: 'center', gap: 16, paddingVertical: 12 },
  channelIcon: { width: 40, height: 40, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  channelText: { flex: 1, fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17 },
  field: { gap: 8 },
  label: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  inputWrap: { flexDirection: 'row', alignItems: 'center', borderRadius: 8, paddingHorizontal: 16, height: 56 },
  input: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  resend: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14, textAlign: 'center' },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  footer: { paddingHorizontal: 20, paddingTop: 8 },
});
