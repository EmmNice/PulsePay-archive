import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Svg, { Path } from 'react-native-svg';
import { formatCardAmount } from '@/lib/cardFx';
import type { Card } from '@/lib/types';

interface CardItemProps {
  card: Card;
  onPress?: () => void;
}

/**
 * The two PulsePay mark faces, as flat white fills — the same geometry as
 * `PulsePayMark` on web (`components/brand/AssistMark.tsx`'s sibling file),
 * hand-ported because this package has no shared SVG component between the two
 * apps. Kept in sync manually; if the web mark's path data changes, update here.
 */
function PulsePayMarkWhite({ size = 22, opacity = 1 }: { size?: number; opacity?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64" fill="none">
      <Path
        d="M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z"
        fill="#FFFFFF"
        fillOpacity={opacity}
      />
      <Path
        d="M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z"
        fill="#FFFFFF"
        fillOpacity={opacity}
      />
      <Path d="M12 47.2 L32 27.2 V43.8 L12 63.8 Z" fill="#FFFFFF" fillOpacity={opacity} />
    </Svg>
  );
}

/**
 * Two card designs, matching the web redesign in `pages/VirtualCards.tsx`
 * (`CardVisual`) — brushed graphite black and deep coral-to-espresso.
 * Previously this used generic multi-colour gradients unrelated to the web
 * card's artwork, so the same account's card looked like two different products
 * depending on which app you opened. `expo-linear-gradient` only takes flat colour
 * stops (no CSS radial/mix-blend layering), so the brushed-metal texture and
 * screen-blend sheen from the web version are approximated here with a plain
 * diagonal gradient across the same colour stops. Verified on a rendered
 * screenshot at this component's fixed size (below), NOT on a physical device —
 * if it reads flat on an actual phone, revisit with `expo-linear-gradient`'s
 * dither prop or an added noise overlay.
 *
 * CURRENCY → COLOURWAY: NGN carries the coral/espresso colourway and USD
 * carries brushed graphite black — the original pairing. (The fix for the
 * coral-card-on-coral-dashboard clash lives in the web Cards page's OWN hero
 * banner colour, not in this currency->colourway mapping.) `getCardTheme` is
 * the one place that mapping lives — see the mirrored `coralTheme` flag in
 * the web version's `CardVisual`.
 */
/*
 * Tuples, not arrays — `LinearGradient` requires at least two colour stops at the
 * TYPE level (`readonly [ColorValue, ColorValue, ...ColorValue[]]`), so it can
 * catch a single-colour gradient at compile time. Casting the stop lists to
 * `string[]` further down (an earlier version of this code did) throws that
 * guarantee away silently — this keeps it, at the cost of writing the theme
 * object's return type explicitly below.
 */
const GRAPHITE_STOPS = ['#1A1A1C', '#0C0C0D', '#050505', '#0A0A0B', '#141416'] as const;
const GRAPHITE_LOCATIONS = [0, 0.3, 0.55, 0.78, 1] as const;
const CORAL_STOPS = ['#F0563A', '#DA4A2E', '#B5371F', '#7E2417', '#5C180F'] as const;
const CORAL_LOCATIONS = [0, 0.26, 0.52, 0.78, 1] as const;

function getCardTheme(currency: string | undefined): {
  /** Drives every visual choice below. NGN = true (coral), USD = false (graphite). */
  coralTheme: boolean;
  stops: typeof GRAPHITE_STOPS | typeof CORAL_STOPS;
  locations: typeof GRAPHITE_LOCATIONS | typeof CORAL_LOCATIONS;
  labelColor: string;
  borderColor: string;
} {
  const isUsd = (currency ?? 'USD').toUpperCase() === 'USD';
  // NGN = coral colourway, USD = graphite colourway.
  const coralTheme = !isUsd;
  return {
    coralTheme,
    stops: coralTheme ? CORAL_STOPS : GRAPHITE_STOPS,
    locations: coralTheme ? CORAL_LOCATIONS : GRAPHITE_LOCATIONS,
    labelColor: coralTheme ? 'rgba(255,255,255,0.75)' : 'rgba(255,255,255,0.42)',
    borderColor: coralTheme ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.07)',
  };
}

export function CardItem({ card, onPress }: CardItemProps) {
  const theme = getCardTheme(card.currency);
  // Extract last 4 from maskedNumber ("**** **** **** 1234" → "1234")
  const last4 = card.maskedNumber?.replace(/\s/g, '').slice(-4) ?? '••••';
  const balance = typeof card.balance === 'string' ? parseFloat(card.balance) : card.balance;

  return (
    <TouchableOpacity onPress={onPress} activeOpacity={0.9}>
      <LinearGradient
        colors={theme.stops}
        locations={theme.locations}
        start={{ x: 0.1, y: 0 }}
        end={{ x: 0.95, y: 1 }}
        style={[styles.card, { borderColor: theme.borderColor }]}
      >
        {/*
          Brand watermark, bled off the trailing edge — the same treatment as the
          web card. Behind the content, clipped by the card's own border radius.
        */}
        <View style={styles.watermark} pointerEvents="none">
          <PulsePayMarkWhite size={150} opacity={theme.coralTheme ? 0.11 : 0.075} />
        </View>

        <View style={styles.top}>
          <View style={styles.brand}>
            <PulsePayMarkWhite size={20} />
            <View style={styles.brandText}>
              <Text style={styles.name}>PulsePay</Text>
              {/* "USD CARD" / "NGN CARD". Was "USD · VIRTUAL" — the word
                  "virtual" is already the name of the section the card sits in,
                  so it spent characters restating context instead of naming the
                  thing the customer needs to distinguish: which currency. */}
              <Text style={[styles.sublabel, { color: theme.labelColor }]}>
                {(card.currency ?? 'USD').toUpperCase()} CARD
              </Text>
            </View>
          </View>
          <Text style={styles.status}>
            {card.status === 'active' ? 'Active' : card.status === 'frozen' ? 'Frozen' : 'Inactive'}
          </Text>
        </View>

        {/* The card's OWN currency — this used formatNaira() unconditionally,
            so a USD card showed its dollar balance with a ₦ sign. */}
        <Text style={styles.balance}>{formatCardAmount(balance, card.currency)}</Text>

        <View style={styles.bottom}>
          <Text style={styles.masked}>•••• •••• •••• {last4}</Text>
          {card.expiryMonth ? (
            <Text style={styles.expiry}>
              {card.expiryMonth}/{card.expiryYear?.slice(-2)}
            </Text>
          ) : null}
        </View>
      </LinearGradient>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 18,
    padding: 20,
    height: 168,
    overflow: 'hidden',
    position: 'relative',
    justifyContent: 'space-between',
    borderWidth: 1,
    // Premium depth: a soft, wide shadow rather than the flat card-list elevation
    // used elsewhere in the app — this is the one surface meant to look like a
    // physical object rather than a UI panel.
    shadowColor: '#000',
    shadowOpacity: 0.35,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 10 },
    elevation: 10,
  },
  watermark: { position: 'absolute', right: -18, top: 6 },
  top: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  brandText: { gap: 2 },
  name: {
    fontFamily: 'Outfit_700Bold',
    fontSize: 13,
    color: '#fff',
    letterSpacing: 0.4,
  },
  sublabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 8.5, letterSpacing: 1.4 },
  status: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11,
    color: 'rgba(255,255,255,0.8)',
    backgroundColor: 'rgba(255,255,255,0.15)',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 20,
  },
  balance: { fontFamily: 'Outfit_700Bold', fontSize: 25, color: '#fff' },
  bottom: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  masked: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13,
    color: 'rgba(255,255,255,0.85)',
    letterSpacing: 2,
  },
  expiry: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, color: 'rgba(255,255,255,0.7)' },
});
