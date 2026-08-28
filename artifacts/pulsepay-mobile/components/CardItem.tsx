import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Svg, { Circle, Path } from 'react-native-svg';
import { Feather } from '@expo/vector-icons';
import type { Card, CardReveal } from '@/lib/types';

interface CardItemProps {
  card: Card;
  onPress?: () => void;
  /**
   * Full credentials, when the customer has just authorised a reveal. Absent
   * means the card renders masked — never a fabricated PAN.
   */
  reveal?: CardReveal | null;
  /** Show the masked number rather than the all-dots placeholder. */
  showMasked?: boolean;
}

/**
 * The two PulsePay mark faces, as flat white fills — the same geometry as
 * `PulsePayMark` on web, hand-ported because this package has no shared SVG
 * component between the two apps. Kept in sync manually; if the web mark's path
 * data changes, update here.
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
 * The Mastercard mark: two overlapping circles plus the wordmark.
 *
 * Drawn rather than shipped as an asset, matching web's `MastercardLogo`, so the
 * two apps cannot drift to different artwork and so it scales without a 2x/3x set.
 * Only rendered when the issuer actually says MASTERCARD — see `NetworkMark`.
 */
function MastercardMark({ size = 30 }: { size?: number }) {
  const overlap = size * 0.28;
  return (
    <View style={{ alignItems: 'center' }}>
      <Svg width={size * 2 - overlap} height={size} viewBox={`0 0 ${size * 2 - overlap} ${size}`}>
        <Circle cx={size / 2} cy={size / 2} r={size / 2} fill="#EB001B" opacity={0.95} />
        <Circle cx={size * 1.5 - overlap} cy={size / 2} r={size / 2} fill="#F79E1B" opacity={0.95} />
      </Svg>
      <Text
        style={{
          fontFamily: 'PlusJakartaSans_700Bold',
          fontSize: size * 0.19,
          color: 'rgba(255,255,255,0.7)',
          letterSpacing: size * 0.06 * 0.19,
          textTransform: 'uppercase',
          marginTop: 1,
        }}
      >
        mastercard
      </Text>
    </View>
  );
}

/**
 * The network mark, or the provider's own name.
 *
 * Deliberately does NOT default to Mastercard artwork. Printing a network logo on
 * a card issued by a different network is a factual claim about where the card is
 * accepted, and getting it wrong sends a customer to a checkout that declines
 * them. Anything we do not have artwork for is rendered as text.
 */
function NetworkMark({ cardType }: { cardType?: string | null }) {
  if ((cardType ?? '').toUpperCase() === 'MASTERCARD') return <MastercardMark size={26} />;
  return (
    <Text
      style={{
        fontFamily: 'PlusJakartaSans_700Bold',
        fontSize: 10,
        letterSpacing: 1.2,
        color: 'rgba(255,255,255,0.85)',
        textTransform: 'uppercase',
      }}
    >
      {cardType?.trim() || 'CARD'}
    </Text>
  );
}

/**
 * The EMV contact plate.
 *
 * The single detail that most makes a rendered rectangle read as a payment card,
 * which is why web draws it and why it is reproduced here rather than dropped:
 * without it the mobile card looked like a coloured panel with text on it while
 * the web card looked like a card. Gold for the graphite colourway, silver for
 * coral — matching web's `EMVChip variant`.
 */
function EmvChip({ variant }: { variant: 'gold' | 'silver' }) {
  const stops =
    variant === 'gold'
      ? (['#f0d78a', '#d9b654', '#c8970a', '#f5e47a', '#b8860b', '#e8c84a'] as const)
      : (['#fafafa', '#dcdcdc', '#b8b8b8', '#f0f0f0', '#a8a8a8', '#e0e0e0'] as const);

  return (
    <View style={styles.chipOuter}>
      <LinearGradient
        colors={stops}
        locations={[0, 0.22, 0.42, 0.58, 0.78, 1]}
        start={{ x: 0.15, y: 0 }}
        end={{ x: 0.85, y: 1 }}
        style={styles.chip}
      >
        {/* Three contact lines and a vertical divider, as on a real contact plate. */}
        <View style={styles.chipLines}>
          <View style={styles.chipLine} />
          <View style={styles.chipLine} />
          <View style={styles.chipLine} />
        </View>
        <View style={styles.chipDivider} pointerEvents="none" />
        <View style={styles.chipPad} pointerEvents="none" />
      </LinearGradient>
    </View>
  );
}

/*
 * Tuples, not arrays — `LinearGradient` requires at least two colour stops at the
 * TYPE level, so it can catch a single-colour gradient at compile time. Casting
 * the stop lists to `string[]` throws that guarantee away silently.
 */
const GRAPHITE_STOPS = ['#1A1A1C', '#0C0C0D', '#050505', '#0A0A0B', '#141416'] as const;
const GRAPHITE_LOCATIONS = [0, 0.3, 0.55, 0.78, 1] as const;
const CORAL_STOPS = ['#F0563A', '#DA4A2E', '#B5371F', '#7E2417', '#5C180F'] as const;
const CORAL_LOCATIONS = [0, 0.26, 0.52, 0.78, 1] as const;
const TERMINATED_STOPS = ['#2E2A29', '#262322', '#1F1D1C'] as const;
const TERMINATED_LOCATIONS = [0, 0.5, 1] as const;
const FROZEN_STOPS = ['#241A1B', '#2E2124', '#1D1617'] as const;
const FROZEN_LOCATIONS = [0, 0.5, 1] as const;

/**
 * CURRENCY → COLOURWAY: NGN carries coral/espresso, USD carries brushed graphite.
 *
 * `getCardTheme` is the one place that mapping lives — mirrored by the
 * `coralTheme` flag in web's `CardVisual`. (The fix for the coral-card-on-coral-
 * dashboard clash lives in the Cards page's own hero colour, not here.)
 */
function getCardTheme(currency: string | undefined, status: Card['status']) {
  const isUsd = (currency ?? 'USD').toUpperCase() === 'USD';
  const coralTheme = !isUsd;
  const terminated = status === 'terminated';
  const frozen = status === 'frozen';

  return {
    coralTheme,
    terminated,
    frozen,
    stops: terminated
      ? TERMINATED_STOPS
      : frozen
        ? FROZEN_STOPS
        : coralTheme
          ? CORAL_STOPS
          : GRAPHITE_STOPS,
    locations: terminated
      ? TERMINATED_LOCATIONS
      : frozen
        ? FROZEN_LOCATIONS
        : coralTheme
          ? CORAL_LOCATIONS
          : GRAPHITE_LOCATIONS,
    labelColor: coralTheme ? 'rgba(255,255,255,0.75)' : 'rgba(255,255,255,0.42)',
    borderColor: terminated
      ? 'rgba(255,255,255,0.06)'
      : coralTheme
        ? 'rgba(255,255,255,0.14)'
        : 'rgba(255,255,255,0.07)',
    contactlessColor: coralTheme ? 'rgba(255,255,255,0.55)' : 'rgba(232,93,74,0.5)',
  };
}

/** "•••• •••• •••• ••••" — the placeholder when nothing has been revealed. */
const PAN_PLACEHOLDER = '••••  ••••  ••••  ••••';

/**
 * The virtual card, drawn to match web's `CardVisual`.
 *
 * ## Why it is a close port rather than an interpretation
 *
 * The same account's card looked like two different products depending on which
 * app you opened: web drew a realistic card — EMV chip, contactless mark, embossed
 * holder name, expiry and CVV fields, network logo — and mobile drew a coloured
 * rectangle with a balance on it. A payment card is a thing customers already know
 * the shape of, and the mobile version not looking like one made the product feel
 * like a different, lesser app.
 *
 * `expo-linear-gradient` takes flat colour stops only — no CSS radial layering or
 * `mix-blend-mode: screen` — so web's brushed-metal hairlines and diagonal sheen
 * are approximated with a diagonal gradient across the same stops. NOT verified on
 * a physical device; if it reads flat on real hardware, revisit with a noise
 * overlay.
 */
export function CardItem({ card, onPress, reveal, showMasked = true }: CardItemProps) {
  const theme = getCardTheme(card.currency, card.status);
  const currency = (card.currency ?? 'USD').toUpperCase();

  /*
   * PAN display, in the same precedence as web: revealed digits, else the masked
   * form, else all dots. There is deliberately no branch that invents digits — the
   * server refuses to fabricate a PAN and so does this.
   */
  const pan = reveal?.fullCardNumber
    ? reveal.fullCardNumber
    : showMasked && card.maskedNumber
      ? card.maskedNumber
      : PAN_PLACEHOLDER;

  const expiry = reveal
    ? `${reveal.expiryMonth}/${String(reveal.expiryYear).slice(-2)}`
    : 'MM/YY';
  // Dots when the issuer did not supply a CVV, never a fabricated one.
  const cvv = reveal?.cvv ?? '•••';

  const body = (
    <LinearGradient
      colors={theme.stops}
      locations={theme.locations}
      start={{ x: 0.1, y: 0 }}
      end={{ x: 0.95, y: 1 }}
      style={[styles.card, { borderColor: theme.borderColor }]}
    >
      {/* Brand watermark, bled off the trailing edge, behind the content. */}
      <View style={styles.watermark} pointerEvents="none">
        <PulsePayMarkWhite
          size={168}
          opacity={theme.terminated ? 0.05 : theme.coralTheme ? 0.11 : 0.075}
        />
      </View>

      {/* Row 1 — brand and the contactless mark. */}
      <View style={styles.top}>
        <View style={styles.brand}>
          <PulsePayMarkWhite size={22} />
          <View style={styles.brandText}>
            <Text style={styles.name}>PulsePay</Text>
            {/*
              "USD CARD" / "NGN CARD". Web said "USD · VIRTUAL"; both now say the
              same thing, and it names the currency rather than restating that a
              card in the virtual-cards section is virtual.
            */}
            <Text style={[styles.sublabel, { color: theme.labelColor }]}>{currency} CARD</Text>
          </View>
        </View>
        {!theme.terminated && (
          // The contactless arcs: a rotated wifi glyph, as on web.
          <View style={styles.contactless}>
            <Feather name="wifi" size={18} color={theme.contactlessColor} />
          </View>
        )}
      </View>

      {/* Row 2 — the contact plate. Silver on coral, gold on graphite. */}
      {!theme.terminated && <EmvChip variant={theme.coralTheme ? 'silver' : 'gold'} />}

      {/* Row 3 — the number. */}
      <Text style={styles.pan} accessibilityLabel={reveal ? 'Card number revealed' : 'Card number hidden'}>
        {pan}
      </Text>

      {/* Row 4 — embossed fields and the network mark. */}
      <View style={styles.bottom}>
        {/*
          The holder field takes the remaining width instead of a fixed cap.

          It previously had `maxWidth: 96`, which truncated a perfectly ordinary
          Nigerian name — "GODSON CHUKWUEMEKA" rendered as "GODSON CHUK…" — while
          leaving empty space to its right. Found by rendering it, not by reading it.
          `flex: 1` here is also what pushes the network mark to the trailing edge, so
          the old `marginLeft: 'auto'` on that is no longer needed.
        */}
        <View style={styles.holderField}>
          <Text style={[styles.fieldLabel, { color: theme.labelColor }]}>CARD HOLDER</Text>
          <Text style={styles.fieldValue} numberOfLines={1} ellipsizeMode="tail">
            {card.nameOnCard?.trim() || '—'}
          </Text>
        </View>
        <View style={styles.field}>
          <Text style={[styles.fieldLabel, { color: theme.labelColor }]}>EXPIRES</Text>
          <Text style={styles.fieldValueMono}>{expiry}</Text>
        </View>
        <View style={styles.field}>
          <Text style={[styles.fieldLabel, { color: theme.labelColor }]}>CVV</Text>
          <Text style={styles.fieldValueMono}>{cvv}</Text>
        </View>
        <View style={styles.network}>
          <NetworkMark cardType={card.cardType} />
        </View>
      </View>

      {/*
        Frozen and pending states are stated ON the card.
        A frozen card that looks identical to a working one is why customers call
        support to ask why a payment declined.
      */}
      {(theme.frozen || card.status === 'pending') && (
        /*
          The status sits in its OWN pill, on a heavier scrim.

          The first version put the icon and the words directly on a 42%-black
          overlay, and at the vertical centre of the card that is exactly where the
          card number is — so "CARD FROZEN" rendered straight through
          "•••• •••• •••• 5647" and neither could be read. A frozen card that cannot
          be identified as frozen is the specific confusion this overlay exists to
          prevent, so it was worse than having nothing.

          The scrim is now heavy enough to push the card content back, and the label
          carries its own background so it stays legible over whatever is beneath it.
        */
        <View style={styles.stateOverlay} pointerEvents="none">
          <View style={styles.statePill}>
            <Feather
              name={theme.frozen ? 'pause-circle' : 'clock'}
              size={16}
              color="#FFFFFF"
            />
            <Text style={styles.stateText}>{theme.frozen ? 'CARD FROZEN' : 'ACTIVATING…'}</Text>
          </View>
        </View>
      )}
    </LinearGradient>
  );

  if (!onPress) return body;
  return (
    <TouchableOpacity onPress={onPress} activeOpacity={0.9} accessibilityRole="button">
      {body}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 18,
    // 1.586:1 is the ISO/IEC 7810 ID-1 ratio every physical bank card uses.
    aspectRatio: 1.586,
    padding: 18,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'space-between',
  },
  watermark: { position: 'absolute', right: -34, top: 4 },
  top: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  brandText: { gap: 1 },
  name: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 11,
    letterSpacing: 1.3,
    color: '#FFFFFF',
  },
  sublabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 8.5, letterSpacing: 1.4 },
  contactless: { transform: [{ rotate: '90deg' }] },

  chipOuter: { marginTop: 2 },
  chip: {
    width: 44,
    height: 34,
    borderRadius: 6,
    justifyContent: 'center',
    overflow: 'hidden',
  },
  chipLines: { justifyContent: 'space-around', paddingVertical: 5, paddingHorizontal: 7, flex: 1 },
  chipLine: { height: StyleSheet.hairlineWidth, backgroundColor: 'rgba(0,0,0,0.28)' },
  chipDivider: {
    position: 'absolute',
    left: '50%',
    top: '15%',
    bottom: '15%',
    width: StyleSheet.hairlineWidth,
    backgroundColor: 'rgba(0,0,0,0.28)',
  },
  chipPad: {
    position: 'absolute',
    left: '26%',
    right: '26%',
    top: '30%',
    bottom: '30%',
    backgroundColor: 'rgba(0,0,0,0.12)',
    borderRadius: 2,
  },

  pan: {
    fontFamily: 'Outfit_600SemiBold',
    fontSize: 15,
    letterSpacing: 2.4,
    color: '#FFFFFF',
    // Keeps the digits legible over the lightest part of the coral gradient.
    textShadowColor: 'rgba(0,0,0,0.6)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 4,
  },

  bottom: { flexDirection: 'row', alignItems: 'flex-end', gap: 12 },
  // Takes the slack, so a long name uses the space that was previously left empty.
  holderField: { gap: 2, flex: 1, minWidth: 0 },
  field: { gap: 2, flexShrink: 0 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 7.5, letterSpacing: 1 },
  fieldValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11, color: '#FFFFFF' },
  fieldValueMono: { fontFamily: 'Outfit_600SemiBold', fontSize: 11, color: '#FFFFFF' },
  network: { alignItems: 'flex-end', flexShrink: 0 },

  stateOverlay: {
    ...StyleSheet.absoluteFillObject,
    // Heavy enough that the card content reads as "behind glass" rather than
    // competing with the label. 0.42 was not.
    backgroundColor: 'rgba(0,0,0,0.62)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  statePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
    backgroundColor: 'rgba(0,0,0,0.55)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.22)',
  },
  stateText: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 11,
    letterSpacing: 1.4,
    color: '#FFFFFF',
  },
});
