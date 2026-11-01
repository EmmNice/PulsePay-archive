import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Svg, { Circle, ClipPath, Defs, Path } from 'react-native-svg';
import { PulsePayMark } from '@/components/PulsePayMark';
import { Feather } from '@expo/vector-icons';
import { panGroups } from '@/lib/cardPan';
import type { Card, CardReveal } from '@/lib/types';

interface CardItemProps {
  card: Card;
  onPress?: () => void;
  reveal?: CardReveal | null;
  showMasked?: boolean;
}

function PulsePayMarkWhite({ size = 22, opacity = 1 }: { size?: number; opacity?: number }) {
  return <PulsePayMark size={size} color="#FFFFFF" opacity={opacity} />;
}

export function MastercardMark({ size = 26, wordmark = true }: { size?: number; wordmark?: boolean }) {
  const r = size / 2;
  const cx1 = r;
  const cx2 = cx1 + size * 0.55;
  const width = cx2 + r;

  return (
    <View style={{ alignItems: 'center' }}>
      <Svg width={width} height={size} viewBox={`0 0 ${width} ${size}`}>
        <Defs>
          {}
          <ClipPath id="mc-lens">
            <Circle cx={cx2} cy={r} r={r} />
          </ClipPath>
        </Defs>
        <Circle cx={cx1} cy={r} r={r} fill="#EB001B" />
        <Circle cx={cx2} cy={r} r={r} fill="#F79E1B" />
        {}
        <Circle cx={cx1} cy={r} r={r} fill="#FF5F00" clipPath="url(#mc-lens)" />
      </Svg>
      {wordmark ? <Text
        style={{
          fontFamily: 'PlusJakartaSans_600SemiBold',
          fontSize: Math.max(6, size * 0.24),
          color: 'rgba(255,255,255,0.82)',
          letterSpacing: 0.1,
          marginTop: 2,
          includeFontPadding: false,
        }}
      >
        mastercard
      </Text> : null}
    </View>
  );
}

const VISA_WORDMARK_PATH =
  'M489.823 143.111C442.988 143.111 401.134 167.393 401.134 212.256C401.134 263.706 ' +
  '475.364 267.259 475.364 293.106C475.364 303.989 462.895 313.731 441.6 313.731C411.377 ' +
  '313.731 388.789 300.119 388.789 300.119L379.123 345.391C379.123 345.391 405.145 ' +
  '356.889 439.692 356.889C490.898 356.889 531.19 331.415 531.19 285.784C531.19 231.419 ' +
  '456.652 227.971 456.652 203.981C456.652 195.455 466.887 186.114 488.122 186.114C512.081 ' +
  '186.114 531.628 196.014 531.628 196.014L541.087 152.289C541.087 152.289 519.818 143.111 ' +
  '489.823 143.111ZM61.3294 146.411L60.1953 153.011C60.1953 153.011 79.8988 156.618 ' +
  '97.645 163.814C120.495 172.064 122.122 176.868 125.971 191.786L167.905 353.486H224.118' +
  'L310.719 146.411H254.635L198.989 287.202L176.282 167.861C174.199 154.203 163.651 ' +
  '146.411 150.74 146.411H61.3294ZM333.271 146.411L289.275 353.486H342.756L386.598 ' +
  '146.411H333.271ZM631.554 146.411C618.658 146.411 611.825 153.318 606.811 165.386L528.458 ' +
  '353.486H584.542L595.393 322.136H663.72L670.318 353.486H719.805L676.633 146.411H631.554Z' +
  'M638.848 202.356L655.473 280.061H610.935L638.848 202.356Z';

export function VisaMark({ width = 46, color = '#FFFFFF' }: { width?: number; color?: string }) {
  const height = (width * 214) / 660;
  return (
    <Svg width={width} height={height} viewBox="60 143 660 214" fill="none">
      <Path
        d={VISA_WORDMARK_PATH}
        fill={color}
        fillRule="evenodd"
      />
    </Svg>
  );
}

export function VerveMark({ height = 26 }: { height?: number }) {
  const width = height * 2.564;
  const discR = height * 0.3673;
  return (
    <View
      style={{
        width,
        height,
        backgroundColor: '#00425F',
        borderRadius: height * 0.06,
        overflow: 'hidden',
        justifyContent: 'center',
      }}
    >
      <View
        style={{
          position: 'absolute',
          left: width * 0.2282 - discR,
          top: height * 0.478 - discR,
          width: discR * 2,
          height: discR * 2,
          borderRadius: discR,
          backgroundColor: '#EE312A',
        }}
      />
      <Text
        style={{
          fontFamily: 'PlusJakartaSans_800ExtraBold',
          fontSize: height * 0.7,
          lineHeight: height,
          color: '#FFFFFF',
          marginLeft: width * 0.115,
          letterSpacing: -height * 0.02,
          includeFontPadding: false,
        }}
      >
        Verve
      </Text>
    </View>
  );
}

function NetworkMark({ cardType }: { cardType?: string | null }) {
  const network = (cardType ?? '').trim().toUpperCase();
  if (network === 'MASTERCARD') return <MastercardMark size={24} />;
  if (network === 'VISA') return <VisaMark width={48} />;
  if (network === 'VERVE') return <VerveMark height={26} />;
  return (
    <Text
      style={{
        fontFamily: 'PlusJakartaSans_700Bold',
        fontSize: 10,
        letterSpacing: 1.2,
        color: 'rgba(255,255,255,0.85)',
        textTransform: 'uppercase',
        includeFontPadding: false,
      }}
    >
      {cardType?.trim() || 'CARD'}
    </Text>
  );
}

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
        {}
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

const GRAPHITE_STOPS = ['#3A363D', '#322E35', '#28252B', '#2E2A31', '#38343B'] as const;
const GRAPHITE_LOCATIONS = [0, 0.28, 0.56, 0.8, 1] as const;
const BURGUNDY_STOPS = ['#7E1F2A', '#5E1520', '#3D0C15', '#4A1019', '#651822'] as const;
const BURGUNDY_LOCATIONS = [0, 0.28, 0.56, 0.8, 1] as const;

const MASTERCARD_STOPS = ['#D86552', '#CE5340', '#C34430', '#B03D2A', '#9F3724'] as const;
const MASTERCARD_LOCATIONS = [0, 0.28, 0.56, 0.8, 1] as const;

const VISA_STOPS = ['#8E2836', '#6B1A26', '#4A1019', '#A83218', '#FF5F00'] as const;
const VISA_LOCATIONS = [0, 0.34, 0.62, 0.88, 1] as const;

const VERVE_STOPS = ['#3D393F', '#363239', '#2E2A31', '#28252B', '#3A363D'] as const;
const VERVE_LOCATIONS = [0, 0.28, 0.56, 0.8, 1] as const;

const TERMINATED_STOPS = ['#2E2A29', '#262322', '#1F1D1C'] as const;
const TERMINATED_LOCATIONS = [0, 0.5, 1] as const;
const FROZEN_STOPS = ['#241A1B', '#2E2124', '#1D1617'] as const;
const FROZEN_LOCATIONS = [0, 0.5, 1] as const;

function getCardTheme(
  currency: string | undefined,
  status: Card['status'],
  network?: string | null,
) {
  const isUsd = (currency ?? 'USD').toUpperCase() === 'USD';
  const tinted = !isUsd;
  const scheme = (network ?? '').trim().toUpperCase();
  const isVisa = scheme === 'VISA';
  const isMastercard = scheme === 'MASTERCARD';
  const isVerve = scheme === 'VERVE';
  const schemeKnown = isVisa || isMastercard || isVerve;
  const terminated = status === 'terminated';
  const frozen = status === 'frozen';

  return {
    coralTheme: schemeKnown ? isMastercard || isVisa : isUsd,
    terminated,
    frozen,
    stops: terminated
      ? TERMINATED_STOPS
      : frozen
        ? FROZEN_STOPS
        : isVisa
          ? VISA_STOPS
          : isMastercard
            ? MASTERCARD_STOPS
            : isVerve
              ? VERVE_STOPS
              : isUsd
                ? BURGUNDY_STOPS
                : GRAPHITE_STOPS,
    locations: terminated
      ? TERMINATED_LOCATIONS
      : frozen
        ? FROZEN_LOCATIONS
        : isVisa
          ? VISA_LOCATIONS
          : isMastercard
            ? MASTERCARD_LOCATIONS
            : isVerve
              ? VERVE_LOCATIONS
              : isUsd
                ? BURGUNDY_LOCATIONS
                : GRAPHITE_LOCATIONS,
    chipVariant: (schemeKnown
      ? isVerve
        ? 'silver'
        : 'gold'
      : isUsd
        ? 'silver'
        : 'gold') as 'silver' | 'gold',
    labelColor: 'rgba(255,255,255,0.62)',
    borderColor: terminated
      ? 'rgba(255,255,255,0.06)'
      :
        'rgba(255,255,255,0.15)',
    contactlessColor: 'rgba(255,255,255,0.55)',
  };
}

const PAN_PLACEHOLDER = '••••  ••••  ••••  ••••';

export function CardItem({ card, onPress, reveal, showMasked = true }: CardItemProps) {
  const theme = getCardTheme(card.currency, card.status, card.cardType);
  const currency = (card.currency ?? 'USD').toUpperCase();

  const pan = reveal?.fullCardNumber
    ? reveal.fullCardNumber
    : showMasked && card.maskedNumber
      ? card.maskedNumber
      : PAN_PLACEHOLDER;

  const expiry = reveal
    ? `${reveal.expiryMonth}/${String(reveal.expiryYear).slice(-2)}`
    : 'MM/YY';
  const cvv = reveal?.cvv ?? '•••';

  const panBlocks = panGroups(pan);

  const body = (
    <LinearGradient
      colors={theme.stops}
      locations={theme.locations}
      start={{ x: 0.1, y: 0 }}
      end={{ x: 0.95, y: 1 }}
      style={[styles.card, { borderColor: theme.borderColor }]}
    >
      {}

      {}
      <LinearGradient
        colors={['rgba(255,255,255,0)', 'rgba(255,255,255,0.07)', 'rgba(255,255,255,0)']}
        locations={[0.15, 0.5, 0.85]}
        start={{ x: 0, y: 1 }}
        end={{ x: 1, y: 0 }}
        style={StyleSheet.absoluteFillObject}
        pointerEvents="none"
      />

      {}
      <LinearGradient
        colors={['rgba(0,0,0,0)', 'rgba(0,0,0,0.16)']}
        locations={[0.55, 1]}
        start={{ x: 0.3, y: 0 }}
        end={{ x: 0.7, y: 1 }}
        style={StyleSheet.absoluteFillObject}
        pointerEvents="none"
      />

      {}
      <View style={styles.topEdgeHighlight} pointerEvents="none" />

      {}
      <View style={styles.watermarkFaint} pointerEvents="none">
        <PulsePayMarkWhite size={230} opacity={theme.terminated ? 0.02 : 0.032} />
      </View>
      <View style={styles.watermark} pointerEvents="none">
        <PulsePayMarkWhite
          size={168}
          opacity={theme.terminated ? 0.05 : theme.coralTheme ? 0.11 : 0.075}
        />
      </View>

      {}
      <View style={styles.top}>
        <View style={styles.brand}>
          <PulsePayMarkWhite size={22} />
          <View style={styles.brandText}>
            <Text style={styles.name}>PulsePay</Text>
            {}
            <Text style={[styles.sublabel, { color: theme.labelColor }]}>{currency} CARD</Text>
          </View>
        </View>
        {!theme.terminated && (
          <View style={styles.contactless}>
            <Feather name="wifi" size={18} color={theme.contactlessColor} />
          </View>
        )}
      </View>

      {}
      {!theme.terminated && <EmvChip variant={theme.chipVariant} />}

      {}
      {panBlocks ? (
        <View
          style={styles.panRow}
          accessible
          accessibilityLabel={reveal ? 'Card number revealed' : 'Card number hidden'}
        >
          {panBlocks.map((block, i) => (
            <Text key={i} style={styles.pan}>
              {block}
            </Text>
          ))}
        </View>
      ) : (
        <Text
          style={[styles.pan, styles.panUngridded]}
          accessibilityLabel={reveal ? 'Card number revealed' : 'Card number hidden'}
        >
          {pan}
        </Text>
      )}

      {}
      <View style={styles.bottom}>
        {}
        <View style={styles.holderField}>
          <Text style={[styles.fieldLabel, { color: theme.labelColor }]}>CARD HOLDER</Text>
          {}
          <Text
            style={styles.fieldValue}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.7}
            ellipsizeMode="tail"
          >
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

      {}
      {(theme.frozen || card.status === 'pending') && (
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
    borderRadius: 20,
    aspectRatio: 1.586,
    padding: 20,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'space-between',
  },
  watermark: { position: 'absolute', right: -34, top: 4 },
  watermarkFaint: { position: 'absolute', left: -76, bottom: -70 },
  topEdgeHighlight: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: StyleSheet.hairlineWidth,
    backgroundColor: 'rgba(255,255,255,0.16)',
  },
  top: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  brandText: { gap: 2 },
  name: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 11.5,
    letterSpacing: 1.4,
    color: '#FFFFFF',
    includeFontPadding: false,
  },
  sublabel: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 8.5,
    letterSpacing: 1.5,
    includeFontPadding: false,
  },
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

  panRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  pan: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 17,
    letterSpacing: 1.1,
    color: '#FFFFFF',
    includeFontPadding: false,
    textShadowColor: 'rgba(0,0,0,0.55)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 4,
  },
  panUngridded: { letterSpacing: 2 },

  bottom: { flexDirection: 'row', alignItems: 'flex-end', gap: 12 },
  holderField: { gap: 3, flex: 1, minWidth: 0 },
  field: { gap: 3, flexShrink: 0 },
  fieldLabel: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 8,
    letterSpacing: 1.2,
    includeFontPadding: false,
  },
  fieldValue: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11.5,
    color: '#FFFFFF',
    includeFontPadding: false,
  },
  fieldValueMono: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11.5,
    color: '#FFFFFF',
    letterSpacing: 0.4,
    includeFontPadding: false,
  },
  network: { alignItems: 'flex-end', justifyContent: 'flex-end', flexShrink: 0 },

  stateOverlay: {
    ...StyleSheet.absoluteFillObject,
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
