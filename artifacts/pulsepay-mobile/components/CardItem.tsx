import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { formatNaira } from '@/lib/api';
import type { Card } from '@/lib/types';

interface CardItemProps {
  card: Card;
  onPress?: () => void;
}

const GRADIENTS: [string, string][] = [
  // First variant is the brand, so a customer's first card is a PulsePay card.
  // The remaining three are deliberate variety for multiple cards and are not
  // brand colours, so they are left alone.
  ['#D86552', '#9F3724'],
  ['#7C3AED', '#5B21B6'],
  ['#0891B2', '#0E7490'],
  ['#059669', '#047857'],
];

function getGradient(seed: number): [string, string] {
  return GRADIENTS[seed % GRADIENTS.length];
}

export function CardItem({ card, onPress }: CardItemProps) {
  const [c1, c2] = getGradient(card.id);
  // Extract last 4 from maskedNumber ("**** **** **** 1234" → "1234")
  const last4 = card.maskedNumber?.replace(/\s/g, '').slice(-4) ?? '••••';
  const balance = typeof card.balance === 'string' ? parseFloat(card.balance) : card.balance;

  return (
    <TouchableOpacity onPress={onPress} activeOpacity={0.9}>
      <LinearGradient
        colors={[c1, c2]}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        style={styles.card}
      >
        <View style={styles.top}>
          <Text style={styles.name} numberOfLines={1}>
            PulsePay {card.currency ?? 'USD'}
          </Text>
          <Text style={styles.status}>
            {card.status === 'active' ? 'Active' : card.status === 'frozen' ? 'Frozen' : 'Inactive'}
          </Text>
        </View>
        <Text style={styles.balance}>{formatNaira(balance)}</Text>
        <View style={styles.bottom}>
          <Text style={styles.masked}>•••• •••• •••• {last4}</Text>
          {card.expiryMonth ? (
            <Text style={styles.expiry}>
              {card.expiryMonth}/{card.expiryYear?.slice(-2)}
            </Text>
          ) : null}
        </View>
        <View style={styles.circle} />
        <View style={styles.circle2} />
      </LinearGradient>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 16,
    padding: 20,
    height: 160,
    overflow: 'hidden',
    position: 'relative',
    justifyContent: 'space-between',
  },
  top: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  name: { fontFamily: 'Outfit_600SemiBold', fontSize: 14, color: '#fff', flex: 1 },
  status: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11,
    color: 'rgba(255,255,255,0.75)',
    backgroundColor: 'rgba(255,255,255,0.15)',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 20,
  },
  balance: { fontFamily: 'Outfit_700Bold', fontSize: 24, color: '#fff' },
  bottom: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  masked: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, color: 'rgba(255,255,255,0.8)', letterSpacing: 2 },
  expiry: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, color: 'rgba(255,255,255,0.7)' },
  circle: { position: 'absolute', width: 120, height: 120, borderRadius: 60, backgroundColor: 'rgba(255,255,255,0.07)', right: -30, top: -30 },
  circle2: { position: 'absolute', width: 80, height: 80, borderRadius: 40, backgroundColor: 'rgba(255,255,255,0.05)', right: 40, bottom: -20 },
});
