import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { toUserMessage } from '@/lib/errors';
import { appAlert, showAppDialog } from '@/lib/appDialog';
import { PROTECTION_KEY, duressPinProblem, securityApi } from '@/lib/securityProtection';
import { useSecureScreen } from '@/lib/secureScreen';

/**
 * Duress PIN: a second 4-digit PIN for when someone forces you to pay.
 *
 * Typing it anywhere the transaction PIN is asked for looks like a normal PIN entry, but quietly
 * stops all money leaving the account (the payment shows as unavailable). Money can still come in.
 * Nothing on the screen changes and no message is sent. When safe, the customer removes the duress PIN
 * here (transaction PIN, password, then a code to their email or phone), which ends it.
 */
export default function DuressPinScreen() {
  useSecureScreen('duress-pin');
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const protection = useQuery({ queryKey: PROTECTION_KEY, queryFn: securityApi.protection, retry: 1 });
  const isSet = !!protection.data?.duressPin.set;

  const [mode, setMode] = useState<'view' | 'set' | 'remove'>('view');
  const [pin, setPin] = useState('');
  const [confirm, setConfirm] = useState('');
  const [currentPin, setCurrentPin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Removal, step 3: the code sent to the email (or phone) on the account.
  const [codeStep, setCodeStep] = useState<{ via: 'email' | 'sms'; masked: string; sms: boolean; email: boolean } | null>(null);
  const [code, setCode] = useState('');

  const reset = () => { setPin(''); setConfirm(''); setCurrentPin(''); setPassword(''); setError(''); setCodeStep(null); setCode(''); };

  const save = async () => {
    setError('');
    const problem = duressPinProblem(pin, confirm);
    if (problem) { setError(problem); return; }
    setBusy(true);
    try {
      await securityApi.setDuressPin({ pin, currentPin, password });
      await qc.invalidateQueries({ queryKey: PROTECTION_KEY });
      reset();
      setMode('view');
      appAlert('Duress PIN saved', 'Remember it, and keep it different from your transaction PIN.');
    } catch (e) {
      setError(toUserMessage(e, 'auth'));
    } finally {
      setBusy(false);
    }
  };

  /** Steps 1–2 (PIN and password) send the code; `via` re-sends it by the other channel. */
  const sendCode = async (via?: 'email' | 'sms') => {
    setError('');
    setBusy(true);
    try {
      const res = await securityApi.removeDuressPin({ currentPin, password, ...(via ? { via } : {}) });
      if (res.code === 'CODE_SENT') {
        setCode('');
        setCodeStep({ via: res.via ?? 'email', masked: res.masked ?? '', sms: !!res.channels?.sms, email: res.channels?.email !== false });
      }
    } catch (e) {
      setError(toUserMessage(e, 'auth'));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setError('');
    if (!codeStep) {
      const sure = await showAppDialog({
        title: 'Remove your duress PIN?',
        message: 'It will stop working straight away. If it was used, your account goes back to normal. We will send you a code to confirm.',
        tone: 'warning',
        actions: [{ label: 'Continue', destructive: true }, { label: 'Cancel', quiet: true }],
      });
      if (sure !== 0) return;
      await sendCode();
      return;
    }
    setBusy(true);
    try {
      const res = await securityApi.removeDuressPin({ currentPin, password, via: codeStep.via, code });
      await qc.invalidateQueries({ queryKey: PROTECTION_KEY });
      // Cards duress froze are unfrozen, so everything that shows them is refreshed too.
      void qc.invalidateQueries();
      reset();
      setMode('view');
      void showAppDialog({
        title: 'Duress PIN removed',
        message: res.message ?? 'Your duress PIN no longer works.',
        tone: 'success',
        actions: [{ label: 'OK' }],
      });
    } catch (e) {
      setError(toUserMessage(e, 'auth'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Duress PIN" />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {mode === 'view' ? (
          <>
            <Text style={[styles.lede, { color: colors.foreground }]}>
              If someone ever forces you to send money, enter your duress PIN instead of your transaction PIN.
            </Text>
            <Point icon="shield" text="Money stops leaving your account: transfers, bills, cards and withdrawals are refused as if the service were unavailable." colors={colors} />
            <Point icon="arrow-down-left" text="Money can still be paid in to you." colors={colors} />
            <Point icon="eye-off" text="Nothing on the screen changes and no message is sent, so the person with you cannot tell." colors={colors} />
            <Point icon="unlock" text="When you are safe, remove the duress PIN here with your transaction PIN, password and a code we send you. Your account goes back to normal." colors={colors} />
            <View style={[styles.status, { backgroundColor: colors.card }]}>
              <Text style={[styles.statusText, { color: colors.foreground }]}>
                {protection.isLoading ? 'Checking…' : isSet ? 'Duress PIN: on' : 'Duress PIN: off'}
              </Text>
            </View>
          </>
        ) : (
          <>
            {mode === 'set' ? (
              <>
                <Text style={[styles.lede, { color: colors.foreground }]}>
                  Choose 4 digits that are different from your transaction PIN and easy for you to remember under stress.
                </Text>
                <SecretField label="New duress PIN" value={pin} onChange={setPin} length={4} testID="duress-new" />
                <SecretField label="Confirm duress PIN" value={confirm} onChange={setConfirm} length={4} testID="duress-confirm" />
              </>
            ) : (
              <Text style={[styles.lede, { color: colors.foreground }]}>Confirm it is you to remove your duress PIN.</Text>
            )}
            {codeStep ? (
              <>
                <Text style={[styles.lede, { color: colors.foreground }]}>
                  Enter the 6-digit code we {codeStep.via === 'sms' ? 'texted' : 'emailed'} to {codeStep.masked || 'you'}.
                </Text>
                <SecretField label="Code" value={code} onChange={setCode} length={6} testID="duress-code" />
                <TouchableOpacity onPress={() => void sendCode(codeStep.via)} disabled={busy}>
                  <Text style={[styles.link, { color: colors.primary }]}>Send a new code</Text>
                </TouchableOpacity>
                {codeStep.sms && codeStep.email ? (
                  <TouchableOpacity onPress={() => void sendCode(codeStep.via === 'sms' ? 'email' : 'sms')} disabled={busy}>
                    <Text style={[styles.link, { color: colors.primary }]}>
                      {codeStep.via === 'sms' ? 'Send it to my email instead' : 'Send it to my phone instead'}
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </>
            ) : null}
            {codeStep ? null : (
            <>
            <SecretField label="Your transaction PIN" value={currentPin} onChange={setCurrentPin} length={4} testID="duress-current" />
            <View style={styles.field}>
              <Text style={[styles.label, { color: colors.foreground }]}>Your account password</Text>
              <View style={[styles.inputWrap, { backgroundColor: colors.card }]}>
                <TextInput
                  value={password}
                  onChangeText={setPassword}
                  secureTextEntry
                  autoCapitalize="none"
                  style={[styles.input, { color: colors.foreground }]}
                  testID="duress-password"
                />
              </View>
            </View>
            </>
            )}
          </>
        )}
        {error ? <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text> : null}
      </ScrollView>
      <View style={[styles.footer, { paddingBottom: bottomPad + 16 }]}>
        {mode === 'view' ? (
          <>
            <Button
              title={isSet ? 'Change duress PIN' : 'Set up duress PIN'}
              onPress={() => { reset(); setMode('set'); }}
              disabled={protection.isLoading || !protection.data?.transactionPinReady}
              size="lg"
              testID="duress-start"
            />
            {!protection.isLoading && !protection.data?.transactionPinReady ? (
              <TouchableOpacity onPress={() => router.push('/(auth)/pin-setup')}>
                <Text style={[styles.link, { color: colors.primary }]}>Set your transaction PIN first</Text>
              </TouchableOpacity>
            ) : null}
            {isSet ? (
              <Button title="Remove duress PIN" variant="outline" onPress={() => { reset(); setMode('remove'); }} style={{ marginTop: 10 }} testID="duress-remove" />
            ) : null}
          </>
        ) : (
          <>
            <Button
              title={mode === 'set' ? 'Save duress PIN' : codeStep ? 'Confirm and remove' : 'Remove duress PIN'}
              onPress={() => void (mode === 'set' ? save() : remove())}
              loading={busy}
              disabled={
                busy || currentPin.length !== 4 || !password ||
                (mode === 'set' && (pin.length !== 4 || confirm.length !== 4)) ||
                (mode === 'remove' && !!codeStep && code.length !== 6)
              }
              size="lg"
              testID="duress-submit"
            />
            <Button title="Cancel" variant="outline" onPress={() => { reset(); setMode('view'); }} style={{ marginTop: 10 }} />
          </>
        )}
      </View>
    </View>
  );
}

function Point({ icon, text, colors }: { icon: keyof typeof Feather.glyphMap; text: string; colors: ReturnType<typeof useColors> }) {
  return (
    <View style={styles.point}>
      <Feather name={icon} size={18} color={colors.primary} style={{ marginTop: 2 }} />
      <Text style={[styles.pointText, { color: colors.foreground }]}>{text}</Text>
    </View>
  );
}

function SecretField({ label, value, onChange, length, testID }: { label: string; value: string; onChange: (v: string) => void; length: number; testID: string }) {
  const colors = useColors();
  return (
    <View style={styles.field}>
      <Text style={[styles.label, { color: colors.foreground }]}>{label}</Text>
      <View style={[styles.inputWrap, { backgroundColor: colors.card }]}>
        <TextInput
          value={value}
          onChangeText={(t) => onChange(t.replace(/\D/g, '').slice(0, length))}
          keyboardType="number-pad"
          secureTextEntry
          maxLength={length}
          placeholder={'•'.repeat(length)}
          placeholderTextColor={colors.mutedForeground}
          style={[styles.input, { color: colors.foreground }]}
          testID={testID}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 12, gap: 16 },
  lede: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 16, lineHeight: 23 },
  point: { flexDirection: 'row', gap: 12 },
  pointText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20 },
  status: { borderRadius: 10, padding: 14 },
  statusText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  field: { gap: 8 },
  label: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  inputWrap: { flexDirection: 'row', alignItems: 'center', borderRadius: 8, paddingHorizontal: 16, height: 56 },
  input: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  link: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, textAlign: 'center', marginTop: 10 },
  footer: { paddingHorizontal: 20, paddingTop: 8 },
});
