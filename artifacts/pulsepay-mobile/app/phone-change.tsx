import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { OtpInput } from '@/components/OtpInput';
import { Banner } from '@/components/StateViews';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';
import type { ReducedLimit } from '@/lib/types';

type Step = 'number' | 'code' | 'done';

interface ChangeReply {
  reducedLimit?: ReducedLimit;
  transferHoldMessage?: string;
}

/**
 * Change the phone number on the account.
 *
 * 1. Enter the new number. If PulsePay can check the customer's face against their BVN/NIN photo,
 *    the server asks for that first and `api` runs the quick face check by itself (lib/identityVerification.ts).
 * 2. Enter the code texted to the new number, which proves it belongs to them.
 * 3. The ₦20,000 / 24-hour limit that follows a number change is shown, with why and until when.
 */
export default function PhoneChangeScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user, refreshUser } = useAuth();

  const [step, setStep] = useState<Step>('number');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sentTo, setSentTo] = useState('');
  const [sandboxCode, setSandboxCode] = useState('');
  const [result, setResult] = useState<ChangeReply>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const sendCode = async () => {
    const res = await api.post<{ masked?: string; sandboxCode?: string }>('/api/auth/resend-otp', {
      email: user?.email,
      channel: 'phone',
    });
    setSentTo(res.masked ?? 'your new number');
    setSandboxCode(res.sandboxCode ?? '');
  };

  const change = async () => {
    setError('');
    setBusy(true);
    try {
      const res = await api.patch<ChangeReply>('/api/auth/profile', { phone: phone.trim() });
      setResult(res);
      await refreshUser().catch(() => {});
      await sendCode().catch(() => setSentTo('your new number'));
      setCode('');
      setStep('code');
    } catch (e) {
      setError(toUserMessage(e, 'generic'));
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    setError('');
    setBusy(true);
    try {
      await api.post('/api/auth/verify-phone', { code });
      await refreshUser().catch(() => {});
      setStep('done');
    } catch (e) {
      setError(toUserMessage(e, 'auth'));
    } finally {
      setBusy(false);
    }
  };

  const digits = phone.replace(/\D/g, '');

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Change phone number" />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {step === 'number' ? (
          <>
            <Text style={[styles.lede, { color: colors.foreground }]}>
              Enter your new Nigerian phone number. To keep your account safe we may ask for a quick face
              check, and for the next 24 hours you can send up to ₦20,000 in total.
            </Text>
            {user?.phone ? (
              <Text style={[styles.muted, { color: colors.mutedForeground }]}>Current number: {user.phone}</Text>
            ) : null}
            <FormInput
              label="New phone number"
              value={phone}
              onChangeText={(t) => setPhone(t.replace(/[^\d+]/g, '').slice(0, 14))}
              keyboardType="phone-pad"
              placeholder="0803 000 0000"
              testID="phone-change-input"
            />
          </>
        ) : null}

        {step === 'code' ? (
          <>
            <Text style={[styles.lede, { color: colors.foreground }]}>
              Enter the 6-digit code we sent to {sentTo}.
            </Text>
            {sandboxCode ? (
              <Text style={[styles.muted, { color: colors.mutedForeground }]}>Test code: {sandboxCode}</Text>
            ) : null}
            <OtpInput value={code} onChange={setCode} onSubmit={() => void verify()} />
            <TouchableOpacity onPress={() => void sendCode().catch((e) => setError(toUserMessage(e, 'auth')))} disabled={busy} accessibilityRole="button">
              <Text style={[styles.link, { color: colors.primary }]}>Resend code</Text>
            </TouchableOpacity>
          </>
        ) : null}

        {step === 'done' ? (
          <Banner tone="success" title="Phone number changed" message={`Your number is now ${user?.phone ?? phone}.`} />
        ) : null}

        {step !== 'number' && result.reducedLimit ? (
          <Banner tone="info" title="Lower limit for 24 hours" message={result.reducedLimit.message} />
        ) : null}
        {step !== 'number' && result.transferHoldMessage ? (
          <Banner tone="warning" message={result.transferHoldMessage} />
        ) : null}

        {error ? <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text> : null}
      </ScrollView>
      <View style={[styles.footer, { paddingBottom: bottomPad + 16 }]}>
        <Button
          title={step === 'number' ? 'Continue' : step === 'code' ? 'Verify number' : 'Done'}
          onPress={() => (step === 'number' ? void change() : step === 'code' ? void verify() : router.back())}
          disabled={busy || (step === 'number' ? digits.length < 10 : step === 'code' ? code.length !== 6 : false)}
          loading={busy}
          size="lg"
          testID="phone-change-submit"
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 12, gap: 18 },
  lede: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 16, lineHeight: 23 },
  muted: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
  link: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14, textAlign: 'center' },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  footer: { paddingHorizontal: 20, paddingTop: 8 },
});
