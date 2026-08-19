import React, { useState } from 'react';
import {
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { formatNaira } from '@/lib/api';

interface BalanceCardProps {
  balance: number;
  name: string;
  accountNumber?: string;
}

export function BalanceCard({ balance, name, accountNumber }: BalanceCardProps) {
  const colors = useColors();
  const [hidden, setHidden] = useState(false);

  return (
    <LinearGradient
      /* Pulse Coral ramp, replacing a blue gradient that predated the coral
         identity. Deepens rather than brightens so the white balance figure on
         top keeps climbing in contrast across the card. */
      colors={['#D86552', '#C34430', '#9F3724']}
      start={{ x: 0, y: 0 }}
      end={{ x: 1, y: 1 }}
      style={styles.card}
    >
      <View style={styles.top}>
        <View>
          <Text style={styles.greeting}>Hello, {name.split(' ')[0]}</Text>
          <Text style={styles.label}>Available Balance</Text>
        </View>
        {/*
          The eye toggle previously had NO padding around the 20px icon and no
          press feedback, so on a real device it read as "does nothing" even
          though the underlying state toggle was wired correctly — a miss
          registered as no visible change at all. hitSlop widens the actual
          touchable area well past the icon's own bounds, the padded wrapper
          gives it a real hit box instead of just the glyph, and activeOpacity
          gives a visible press response so a successful tap is never silent.
        */}
        <TouchableOpacity
          onPress={() => setHidden((h) => !h)}
          hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}
          style={styles.eyeToggle}
          activeOpacity={0.6}
          accessibilityRole="button"
          accessibilityLabel={hidden ? 'Show balance' : 'Hide balance'}
        >
          <Feather name={hidden ? 'eye-off' : 'eye'} size={20} color="rgba(255,255,255,0.7)" />
        </TouchableOpacity>
      </View>

      <Text style={styles.balance}>
        {hidden ? '₦ • • • • •' : formatNaira(balance)}
      </Text>

      {accountNumber && (
        <View style={styles.account}>
          <Feather name="credit-card" size={14} color="rgba(255,255,255,0.7)" />
          <Text style={styles.accountText}>{accountNumber}</Text>
        </View>
      )}

      {/* Decorative circles */}
      <View style={styles.circle1} />
      <View style={styles.circle2} />
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 20,
    padding: 24,
    minHeight: 160,
    overflow: 'hidden',
    position: 'relative',
  },
  top: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: 12,
  },
  eyeToggle: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  greeting: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    color: 'rgba(255,255,255,0.75)',
    marginBottom: 2,
  },
  label: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13,
    color: 'rgba(255,255,255,0.85)',
  },
  balance: {
    fontFamily: 'Outfit_700Bold',
    fontSize: 36,
    color: '#FFFFFF',
    marginBottom: 16,
    letterSpacing: -0.5,
  },
  account: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  accountText: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13,
    color: 'rgba(255,255,255,0.75)',
  },
  circle1: {
    position: 'absolute',
    width: 140,
    height: 140,
    borderRadius: 70,
    backgroundColor: 'rgba(255,255,255,0.06)',
    right: -30,
    top: -40,
  },
  circle2: {
    position: 'absolute',
    width: 100,
    height: 100,
    borderRadius: 50,
    backgroundColor: 'rgba(255,255,255,0.05)',
    right: 40,
    bottom: -20,
  },
});
