import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { formatNaira } from '@/lib/api';

interface BalanceCardProps {
  balance: number;
}

/**
 * The home balance hero — mirrors web's Dashboard.tsx balance card.
 *
 * ## Why the eye toggle appeared broken
 *
 * The toggle's state wiring was always correct: `hidden` flipped, and the
 * amount below read from it. What was wrong is that the two decorative circles
 * were rendered AFTER the toggle in JSX order and were NOT marked
 * `pointerEvents="none"`. In React Native, later siblings paint on top and
 * receive touches first — and `circle1` (140x140 at right:-30 / top:-40) sits
 * directly over the top-right corner where the eye button is. So every tap
 * landed on a decorative circle instead of the button, and nothing happened.
 *
 * Adding `hitSlop` (an earlier attempt at this) could never have fixed it: the
 * problem was never the size of the target, it was that something invisible was
 * sitting on top of it. Both circles are now `pointerEvents="none"`, and they
 * are rendered FIRST so the paint order matches the intent as well.
 *
 * ## What is shown, and what is deliberately not
 *
 * Matches web: "TOTAL BALANCE" / "NGN Wallet", the amount (masked as `₦ *****`
 * when hidden), then Add Money + Send Money.
 *
 * The account number is deliberately NOT shown here. Web renders an
 * `<AccountState/>` chip in this position, but on mobile the customer asked for
 * it to stay off the home screen — it is one tap away under Add Money, which is
 * the only place it is actually needed (to receive a transfer).
 */
export function BalanceCard({ balance }: BalanceCardProps) {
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
      {/*
        Decorative only — rendered FIRST and pointerEvents="none" so they can
        never intercept a tap meant for the eye toggle. See the docblock: this
        is the actual cause of the "hide balance does nothing" report.
      */}
      <View style={styles.circle1} pointerEvents="none" />
      <View style={styles.circle2} pointerEvents="none" />

      <View style={styles.top}>
        <View>
          <Text style={styles.label}>TOTAL BALANCE</Text>
          <Text style={styles.sublabel}>NGN Wallet</Text>
        </View>
        <TouchableOpacity
          onPress={() => setHidden((h) => !h)}
          hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}
          style={styles.eyeToggle}
          activeOpacity={0.6}
          accessibilityRole="button"
          accessibilityLabel={hidden ? 'Show balance' : 'Hide balance'}
          accessibilityState={{ selected: !hidden }}
        >
          <Feather name={hidden ? 'eye-off' : 'eye'} size={18} color="#FFFFFF" />
        </TouchableOpacity>
      </View>

      <Text style={styles.balance} accessibilityLabel={hidden ? 'Balance hidden' : formatNaira(balance)}>
        {hidden ? '₦ *****' : formatNaira(balance)}
      </Text>

      {/* Add Money / Send Money — the same two primary actions, in the same
          order, as web's balance card. */}
      <View style={styles.actions}>
        <TouchableOpacity
          style={[styles.actionBtn, styles.actionSecondary]}
          onPress={() => router.push('/add-money')}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel="Add money"
        >
          <Feather name="plus-circle" size={16} color="#FFFFFF" />
          <Text style={styles.actionText}>Add Money</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.actionBtn, styles.actionPrimary]}
          onPress={() => router.push('/send-external')}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel="Send money"
        >
          <Feather name="arrow-up-right" size={16} color="#9F3724" />
          <Text style={[styles.actionText, styles.actionTextPrimary]}>Send Money</Text>
        </TouchableOpacity>
      </View>
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 20,
    padding: 22,
    overflow: 'hidden',
    position: 'relative',
    gap: 14,
  },
  top: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  label: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 11,
    letterSpacing: 1.2,
    color: 'rgba(255,255,255,0.9)',
  },
  sublabel: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    color: 'rgba(255,255,255,0.65)',
    marginTop: 2,
  },
  eyeToggle: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
    backgroundColor: 'rgba(255,255,255,0.18)',
  },
  balance: {
    fontFamily: 'Outfit_700Bold',
    fontSize: 36,
    color: '#FFFFFF',
    letterSpacing: -0.5,
  },
  actions: { flexDirection: 'row', gap: 12 },
  actionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 13,
    borderRadius: 12,
  },
  actionSecondary: {
    backgroundColor: 'rgba(255,255,255,0.16)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.28)',
  },
  actionPrimary: { backgroundColor: '#FFFFFF' },
  actionText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, color: '#FFFFFF' },
  actionTextPrimary: { color: '#9F3724', fontFamily: 'PlusJakartaSans_700Bold' },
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
