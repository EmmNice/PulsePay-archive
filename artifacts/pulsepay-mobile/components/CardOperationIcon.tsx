import React from 'react';
import { View } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import type { OwnOperation } from '@/lib/cardMerchants';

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

export function CardOperationIcon({ icon, size = 40 }: { icon: OwnOperation['icon']; size?: number }) {
  const colors = useColors();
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
