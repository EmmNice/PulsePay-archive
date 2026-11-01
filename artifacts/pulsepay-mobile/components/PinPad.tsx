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
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 18,
    textAlign: 'center',
  },
});
