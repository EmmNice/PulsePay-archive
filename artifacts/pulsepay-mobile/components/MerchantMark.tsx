import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { useThemePreference } from '@/context/ThemeContext';
import { useColors } from '@/hooks/useColors';
import { MastercardMark, VerveMark, VisaMark } from '@/components/CardItem';
import {
  LOGO_REQUEST_HEADERS,
  cardNetworkOf,
  initialsFor,
  merchantLogoUrl,
  merchantTile,
  type CardNetwork,
  type CardTransactionMerchant,
} from '@/lib/cardMerchants';

/** The Visa wordmark's own blue, for drawing it on a white tile. */
const VISA_BLUE = '#1A1F71';
/** Card-network marks are drawn on white, the way the networks specify them. */
const NETWORK_TILE = '#FFFFFF';

/**
 * A card transaction's logo: the merchant's logo when we have one (Netflix, Spotify, Amazon), else
 * the network of the card that paid (Visa, Mastercard, Verve), else the merchant's initials.
 */
export function MerchantMark({
  merchant,
  title,
  size = 44,
  network,
}: {
  merchant: CardTransactionMerchant | null | undefined;
  title: string;
  size?: number;
  /** The paying card's network (`card.cardType`), shown when the merchant has no logo. */
  network?: string | null;
}) {
  const colors = useColors();
  const { effective } = useThemePreference();
  const logoUrl = merchantLogoUrl(merchant, effective === 'dark' ? 'dark' : 'light');

  const [logoFailed, setLogoFailed] = useState(false);
  const showLogo = !!logoUrl && !logoFailed;
  const scheme = cardNetworkOf(network);
  const radius = Math.round(size * 0.28);

  if (!showLogo && scheme) {
    return (
      <View
        style={[
          styles.tile,
          { width: size, height: size, borderRadius: radius, backgroundColor: NETWORK_TILE, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth },
        ]}
        accessible
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        testID="merchant-mark-network"
      >
        <NetworkGlyph scheme={scheme} size={size} />
      </View>
    );
  }

  const tile = merchantTile(merchant);
  const mark = merchant?.mark?.trim() || initialsFor(title);

  return (
    <View
      style={[
        styles.tile,
        {
          width: size,
          height: size,
          borderRadius: radius,
          // Behind a logo the tile is white, so a transparent PNG never sits on a coloured block.
          backgroundColor: showLogo ? NETWORK_TILE : tile.bg,
          borderColor: colors.border,
          borderWidth: showLogo ? StyleSheet.hairlineWidth : 0,
        },
      ]}
      accessible
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {showLogo ? null : (
        <Text numberOfLines={1} style={[styles.mark, { color: tile.fg, fontSize: Math.round(size * 0.36) }]}>
          {mark}
        </Text>
      )}

      {showLogo ? (
        <Image
          source={{ uri: logoUrl as string, headers: LOGO_REQUEST_HEADERS }}
          style={[StyleSheet.absoluteFill, { borderRadius: radius, margin: Math.max(2, Math.round(size * 0.12)) }]}
          contentFit="contain"
          transition={140}
          cachePolicy="memory-disk"
          onError={() => setLogoFailed(true)}
          accessible={false}
        />
      ) : null}
    </View>
  );
}

function NetworkGlyph({ scheme, size }: { scheme: CardNetwork; size: number }) {
  if (scheme === 'VISA') return <VisaMark width={Math.round(size * 0.66)} color={VISA_BLUE} />;
  if (scheme === 'MASTERCARD') return <MastercardMark size={Math.round(size * 0.4)} wordmark={false} />;
  return <VerveMark height={Math.round(size * 0.3)} />;
}

const styles = StyleSheet.create({
  tile: {
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  mark: {
    fontFamily: 'PlusJakartaSans_700Bold',
    textAlign: 'center',
    includeFontPadding: false,
  },
});
