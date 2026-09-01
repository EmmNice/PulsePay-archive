import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import {
  brandFor,
  fallbackBrand,
  markFontSize,
  type BillerKind,
  type ProviderBrand,
} from '@/lib/providerBrands';

/**
 * A biller's brand mark — MTN's yellow, Airtel's red, DStv's blue.
 *
 * See `lib/providerBrands.ts` for why these are drawn from brand colour and a wordmark
 * rather than bundled logo images: trademark, download size on a mobile connection, blank
 * tiles while a remote image loads, inconsistent aspect ratios, and iOS parity for free.
 *
 * ## Why it always renders something
 *
 * An unknown id falls back to a neutral tile with its own initials rather than `null`. These
 * screens are where a customer chooses who to pay, and a gap in a row of marks is
 * indistinguishable from a broken screen — so a biller the API knows about before this
 * catalogue does degrades in appearance, never in function.
 */
export function ProviderMark({
  id,
  kind = 'network',
  size = 40,
  selected = false,
}: {
  id: string;
  kind?: BillerKind;
  size?: number;
  /**
   * Draws a ring in the brand's own colour.
   *
   * The selected state is carried by the mark itself rather than only by the row around it,
   * because on these screens the mark is what the eye lands on — and "which one did I pick"
   * is the question a customer asks immediately before authorising a payment.
   */
  selected?: boolean;
}) {
  const brand: ProviderBrand = brandFor(id) ?? fallbackBrand(id, kind);

  return (
    <View
      style={[
        styles.tile,
        {
          width: size,
          height: size,
          // Squircle-ish: a 28% radius reads as a modern app icon at every size, where a
          // fixed radius looks like a rounded box on a large tile and a circle on a small one.
          borderRadius: Math.round(size * 0.28),
          backgroundColor: brand.bg,
        },
        selected && { borderWidth: 2, borderColor: brand.bg },
      ]}
      accessible
      accessibilityLabel={brand.label}
    >
      <Text
        numberOfLines={1}
        style={[
          styles.mark,
          {
            color: brand.fg,
            fontSize: markFontSize(brand.mark, size),
            // Tightened as the wordmark lengthens, which is what keeps "KEDCO" from
            // touching the tile edge while "9" stays optically centred.
            letterSpacing: brand.mark.length > 3 ? -0.4 : 0,
          },
        ]}
      >
        {brand.mark}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  tile: {
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  mark: {
    /*
     * Outfit, the brand's own display face, rather than the system font. A wordmark set in
     * whatever the OS defaults to is the detail that makes an otherwise finished screen look
     * assembled — and it differs between Android and iOS, so the same tile would not match
     * itself across platforms.
     */
    fontFamily: 'Outfit_700Bold',
    textAlign: 'center',
    includeFontPadding: false,
  },
});
