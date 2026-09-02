import React from 'react';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { useBillerBrands } from '@/hooks/useBillerBrands';
import { useThemePreference } from '@/context/ThemeContext';
import { LOGO_REQUEST_HEADERS, logoUrlFor } from '@/lib/billerLogos';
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

  const brandIndex = useBillerBrands();
  /*
   * The theme decides WHICH logo, because the variant is baked into the URL.
   * `effective` resolves the customer's own Light/Dark/System choice against the
   * OS, so a mark designed for a white background is not served onto a dark screen.
   */
  const { effective } = useThemePreference();
  const logoUrl = logoUrlFor(id, brandIndex, effective === 'dark' ? 'dark' : 'light');

  /*
   * A logo that failed is remembered for the life of this component.
   *
   * Without this, a broken URL retries on every re-render — and these tiles
   * re-render on every keystroke of a phone number. One failure per mount is the
   * budget; after that the drawn tile is the answer.
   */
  const [logoFailed, setLogoFailed] = useState(false);
  const showLogo = !!logoUrl && !logoFailed;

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
          /*
           * The brand colour stays even when a logo is shown.
           *
           * It is what is visible during decode, and it is what remains if the image
           * never arrives. This is the mechanism that makes a remote logo safe on a
           * payment screen: there is no state in which the tile is blank.
           *
           * A logo is padded onto it rather than filling it, so a mark with its own
           * white background does not fight the brand colour at the corners.
           */
          backgroundColor: brand.bg,
        },
        selected && { borderWidth: 2, borderColor: brand.bg },
      ]}
      accessible
      accessibilityLabel={brand.label}
    >
      {/*
        The drawn wordmark is ALWAYS rendered, and the logo sits on top of it.
        
        Not an either/or: rendering the text only when the logo has failed would
        show an empty tile for the duration of the decode, which is the exact
        objection `providerBrands.ts` raises against remote logos. This way the
        tile is complete at first paint and the logo replaces it silently.
      */}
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

      {showLogo ? (
        <Image
          source={{
            uri: logoUrl as string,
            // Required by the logo CDN; React Native sends no Referer of its own.
            // See lib/billerLogos.ts.
            headers: LOGO_REQUEST_HEADERS,
          }}
          style={[
            StyleSheet.absoluteFill,
            {
              borderRadius: Math.round(size * 0.28),
              // A brand mark needs breathing room inside the tile; edge-to-edge
              // reads as a cropped screenshot rather than a logo.
              margin: Math.max(2, Math.round(size * 0.12)),
            },
          ]}
          // The mark is drawn to fit, never cropped — a squashed logo is worse
          // than the wordmark it replaced.
          contentFit="contain"
          // Cross-fade over the wordmark rather than a hard swap.
          transition={140}
          // Logos are immutable for a given URL, so let the layer below cache
          // hard and stop re-requesting on every screen mount.
          cachePolicy="memory-disk"
          onError={() => setLogoFailed(true)}
          accessible={false}
        />
      ) : null}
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
