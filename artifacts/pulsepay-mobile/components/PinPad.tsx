import React, { useCallback, useState } from 'react';
import {
  StyleSheet,
  Text,
  TouchableOpacity,
  Vibration,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';

const PIN_LENGTH = 4;

interface PinPadProps {
  onComplete: (pin: string) => void;
  label?: string;
  error?: string;
  loading?: boolean;
}

export function PinPad({ onComplete, label = 'Enter your PIN', error, loading }: PinPadProps) {
  const colors = useColors();
  const [pin, setPin] = useState('');

  const handleKey = useCallback(
    (key: string) => {
      if (loading) return;
      if (key === 'del') {
        setPin((p) => p.slice(0, -1));
        return;
      }
      if (pin.length >= PIN_LENGTH) return;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const next = pin + key;
      setPin(next);
      if (next.length === PIN_LENGTH) {
        setTimeout(() => {
          onComplete(next);
          setPin('');
        }, 100);
      }
    },
    [pin, loading, onComplete],
  );

  const keys = [
    ['1', '2', '3'],
    ['4', '5', '6'],
    ['7', '8', '9'],
    ['', '0', 'del'],
  ];

  return (
    <View style={styles.container}>
      <Text style={[styles.label, { color: colors.foreground }]}>{label}</Text>

      {/* Dots */}
      <View style={styles.dots}>
        {Array.from({ length: PIN_LENGTH }).map((_, i) => (
          <View
            key={i}
            style={[
              styles.dot,
              {
                backgroundColor:
                  i < pin.length ? colors.primary : colors.border,
              },
            ]}
          />
        ))}
      </View>

      {error ? (
        <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text>
      ) : null}

      {/* Keypad */}
      <View style={styles.keypad}>
        {keys.map((row, ri) => (
          <View key={ri} style={styles.row}>
            {row.map((key, ki) =>
              key === '' ? (
                <View key={ki} style={styles.keyPlaceholder} />
              ) : (
                <TouchableOpacity
                  key={ki}
                  style={[styles.key, { backgroundColor: key === 'del' ? 'transparent' : colors.card }]}
                  onPress={() => handleKey(key)}
                  activeOpacity={0.7}
                >
                  {key === 'del' ? (
                    <Feather name="delete" size={22} color={colors.foreground} />
                  ) : (
                    <Text style={[styles.keyText, { color: colors.foreground }]}>{key}</Text>
                  )}
                </TouchableOpacity>
              ),
            )}
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    gap: 24,
    paddingVertical: 8,
  },
  label: {
    fontFamily: 'Outfit_600SemiBold',
    fontSize: 18,
  },
  dots: {
    flexDirection: 'row',
    gap: 16,
  },
  dot: {
    width: 14,
    height: 14,
    borderRadius: 7,
  },
  error: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    textAlign: 'center',
    marginTop: -12,
  },
  keypad: {
    gap: 4,
    width: '100%',
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 4,
  },
  key: {
    width: 80,
    height: 64,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keyPlaceholder: {
    width: 80,
    height: 64,
  },
  keyText: {
    fontFamily: 'Outfit_500Medium',
    fontSize: 24,
  },
});
