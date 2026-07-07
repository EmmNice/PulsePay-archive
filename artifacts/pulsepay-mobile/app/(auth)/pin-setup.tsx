import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { api } from '@/lib/api';
import { PinPad } from '@/components/PinPad';
import { useAuth } from '@/context/AuthContext';

type Step = 'enter' | 'confirm';

export default function PinSetupScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { refreshUser } = useAuth();

  const [step, setStep] = useState<Step>('enter');
  const [firstPin, setFirstPin] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handlePin = async (pin: string) => {
    if (step === 'enter') {
      setFirstPin(pin);
      setStep('confirm');
      return;
    }
    // confirm step
    if (pin !== firstPin) {
      setError('PINs do not match. Try again.');
      setStep('enter');
      setFirstPin('');
      return;
    }
    setError('');
    setLoading(true);
    try {
      await api.post('/api/user/pin/set', { pin });
      await refreshUser();
      router.replace('/(tabs)');
    } catch (err: any) {
      setError(err?.message || 'Failed to set PIN.');
      setStep('enter');
    } finally {
      setLoading(false);
    }
  };

  return (
    <View
      style={[
        styles.container,
        { backgroundColor: colors.background, paddingTop: insets.top + 40, paddingBottom: insets.bottom + 32 },
      ]}
    >
      <Text style={[styles.title, { color: colors.foreground }]}>Set Transaction PIN</Text>
      <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
        {step === 'enter'
          ? 'Choose a 4-digit PIN for authorising transactions'
          : 'Re-enter your PIN to confirm'}
      </Text>

      <View style={styles.padContainer}>
        <PinPad
          key={step}
          label={step === 'enter' ? 'Enter PIN' : 'Confirm PIN'}
          onComplete={handlePin}
          error={error}
          loading={loading}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, paddingHorizontal: 24, gap: 16, alignItems: 'center' },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5, textAlign: 'center' },
  subtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center', lineHeight: 22 },
  padContainer: { width: '100%', marginTop: 24 },
});
