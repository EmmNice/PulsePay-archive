import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { PinKeypad } from '@/components/PinKeypad';
import { useAuth } from '@/context/AuthContext';
import { appAlert } from '@/lib/appDialog';
import {
  APP_PASSCODE_LENGTH,
  checkAppPasscode,
  hasAppPasscode,
  passcodeProblem,
  removeAppPasscode,
  setAppPasscode,
} from '@/lib/appPasscode';

type Step = 'loading' | 'current' | 'new' | 'confirm';

/**
 * Set or change the 6-digit app passcode that opens PulsePay. It is not the transaction PIN:
 * the PIN approves payments, the passcode only unlocks the app on this phone.
 */
export default function AppPasscodeScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user, biometricEnabled, disableBiometric } = useAuth();
  const userId = user?.id != null ? String(user.id) : '';
  const [exists, setExists] = useState(false);
  const [step, setStep] = useState<Step>('loading');
  const [value, setValue] = useState('');
  const [first, setFirst] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    void hasAppPasscode(userId).then((has) => {
      setExists(has);
      setStep(has ? 'current' : 'new');
    });
  }, [userId]);

  const onComplete = async (code: string) => {
    setError('');
    setValue('');
    if (step === 'current') {
      const r = await checkAppPasscode(userId, code);
      if (r.ok) { setStep('new'); return; }
      if (r.disabled) {
        await removeAppPasscode();
        setExists(false);
        setStep('new');
        setError('Too many wrong tries. Your old passcode was removed; choose a new one.');
        return;
      }
      setError(`That passcode is not right. ${r.attemptsLeft} attempt${r.attemptsLeft === 1 ? '' : 's'} left.`);
      return;
    }
    if (step === 'new') {
      const problem = passcodeProblem(code);
      if (problem) { setError(problem); return; }
      setFirst(code);
      setStep('confirm');
      return;
    }
    if (code !== first) {
      setFirst('');
      setStep('new');
      setError('Those passcodes do not match. Start again.');
      return;
    }
    await setAppPasscode(userId, code);
    // The passcode becomes the only way to open the app, so biometric unlock is switched off.
    if (biometricEnabled) await disableBiometric();
    router.back();
  };

  const remove = () =>
    appAlert('Turn off the app passcode?', 'You will open the app with your password, or turn on biometrics in Security.', [
      { text: 'Keep it', style: 'cancel' },
      { text: 'Turn off', style: 'destructive', onPress: () => { void removeAppPasscode().then(() => router.back()); } },
    ]);

  const title =
    step === 'current' ? 'Enter your current passcode' : step === 'confirm' ? 'Confirm your passcode' : 'Choose a 6-digit passcode';

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="App passcode" />
      <View style={[styles.body, { paddingBottom: bottomPad + 16 }]}>
        <Text style={[styles.title, { color: colors.foreground }]}>{title}</Text>
        <Text style={[styles.sub, { color: colors.mutedForeground }]}>
          You use it to open PulsePay on this phone. It is different from your transaction PIN.
          Turning it on switches off biometric unlock.
        </Text>
        {step !== 'loading' ? (
          <PinKeypad
            key={step}
            value={value}
            onChange={(v) => { setValue(v); setError(''); }}
            onComplete={(c) => void onComplete(c)}
            error={error}
            length={APP_PASSCODE_LENGTH}
            testIDPrefix="passcode"
          />
        ) : null}
        {exists && step === 'current' ? (
          <TouchableOpacity onPress={remove} accessibilityRole="button" testID="passcode-remove">
            <Text style={[styles.link, { color: colors.destructive }]}>Turn off app passcode</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { flex: 1, paddingHorizontal: 24, paddingTop: 16, gap: 12, alignItems: 'center' },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20, textAlign: 'center' },
  sub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20, marginBottom: 8 },
  link: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, marginTop: 8 },
});
