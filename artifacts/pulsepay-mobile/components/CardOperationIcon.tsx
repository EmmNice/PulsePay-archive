import React from 'react';
import { View } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { CounterpartyLogo } from '@/components/CounterpartyLogo';
import type { CardNetwork } from '@/lib/counterpartyMark';
import type { OwnOperation } from '@/lib/cardMerchants';

function cardScheme(network?: string | null): CardNetwork | null {
  const n = String(network ?? '').trim().toUpperCase();
  return n === 'VISA' || n === 'MASTERCARD' || n === 'VERVE' ? n : null;
}

/**
 * The icon for a card's own movements (top-up, withdrawal, fees, refunds): a solid card glyph,
 * the same filled style as the rest of the app, instead of a thin outline arrow.
 */
export const CARD_OPERATION_GLYPH: Record<OwnOperation['icon'], keyof typeof MaterialCommunityIcons.glyphMap> = {
  'arrow-down-left': 'credit-card-plus',
  'arrow-up-right': 'credit-card-minus',
  'credit-card': 'credit-card',
  percent: 'percent-circle',
  'rotate-ccw': 'credit-card-refund',
};

/**
 * The mark for a movement on the card itself. When the card's scheme is known it is the card's own
 * logo (VISA, Mastercard, Verve), so a top-up or fee reads as "this card". Purchases use the
 * merchant's mark instead (MerchantMark). Every card list uses this one component, so they match.
 */
export function CardOperationIcon({
  icon,
  size = 40,
  network,
}: {
  icon: OwnOperation['icon'];
  size?: number;
  network?: string | null;
}) {
  const colors = useColors();
  const scheme = cardScheme(network);
  if (scheme) return <CounterpartyLogo spec={{ kind: 'card', network: scheme }} size={size} />;
  // Money coming onto the card is green, as everywhere else; the rest take the theme colour.
  const tint = icon === 'arrow-down-left' || icon === 'rotate-ccw' ? colors.credit : colors.primaryFill;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: `${tint}26`,
      }}
    >
      <MaterialCommunityIcons name={CARD_OPERATION_GLYPH[icon]} size={Math.round(size * 0.5)} color={tint} />
    </View>
  );
}
