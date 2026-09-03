import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { useThemePreference } from '@/context/ThemeContext';
import {
  LOGO_REQUEST_HEADERS,
  initialsFor,
  merchantLogoUrl,
  merchantTile,
  type CardTransactionMerchant,
} from '@/lib/cardMerchants';

/**
 * A merchant's mark in the card ledger.
 *
 * ## The contract, borrowed wholesale from `ProviderMark`
 *
 * The coloured tile with initials is ALWAYS drawn, and a logo composites on top of
 * it when one exists. Not an either/or, and not "text while loading": rendering the
 * initials only after a failure would leave an empty square for the duration of
 * every image decode, which is the exact objection `lib/providerBrands.ts` raises
 * against remote logos on a payment surface.
 *
 * So there is no state in which this renders blank — not on a cold start, not
 * offline, not for a merchant no brand index has ever heard of.
 *
 * ## Why this is not just `ProviderMark`
 *
 * They look nearly identical and they are fed completely differently. `ProviderMark`
 * takes a biller id and looks it up in a catalogue that is compiled into the app and
 * refreshed from one cached endpoint — it can do that because there are fifteen
 * billers and the app ships knowing all of them.
 *
 * A merchant set is open-ended and discovered from real spend, so there is no
 * catalogue to ship and no id to look up. The brand arrives INLINE on the
 * transaction that mentions it, already resolved. Forcing that through
 * `ProviderMark`'s hook-and-index shape would mean either fetching a merchant
 * catalogue of unbounded size, or a lookup per row.
 */
export function MerchantMark({
  merchant,
  /** Used for initials when the row predates the merchant columns. */
  title,
  size = 44,
}: {
  merchant: CardTransactionMerchant | null | undefined;
  title: string;
  size?: number;
}) {
  /*
   * The theme decides WHICH logo, because the variant is baked into the URL and the
   * CDN has no "auto". `effective` resolves the customer's Light/Dark/System choice
   * against the OS, so a mark drawn for a white background is not served onto a
   * dark screen.
   */
  const { effective } = useThemePreference();
  const logoUrl = merchantLogoUrl(merchant, effective === 'dark' ? 'dark' : 'light');

  /*
   * A failed logo is remembered for the life of this component.
   *
   * Without it a broken URL retries on every re-render, and a transaction list
   * re-renders on every scroll frame. One attempt per mount is the budget; after
   * that the drawn tile is the answer.
   */
  const [logoFailed, setLogoFailed] = useState(false);
  const showLogo = !!logoUrl && !logoFailed;

  const tile = merchantTile(merchant);
  // The server's mark is preferred; the local fallback only matters for rows
  // written before merchants were recorded at all.
  const mark = merchant?.mark?.trim() || initialsFor(title);
  const radius = Math.round(size * 0.28);

  return (
    <View
      style={[
        styles.tile,
        {
          width: size,
          height: size,
          // 28% reads as a modern app icon at any size, where a fixed radius looks
          // like a rounded box when large and a circle when small.
          borderRadius: radius,
          backgroundColor: tile.bg,
        },
      ]}
      accessible
      // The merchant name is already read out by the row's title, so this tile is
      // decorative to a screen reader and announcing it twice is noise.
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Text
        numberOfLines={1}
        style={[
          styles.mark,
          {
            color: tile.fg,
            // Two characters in a 44px tile; scaled so it holds at any size.
            fontSize: Math.round(size * 0.36),
          },
        ]}
      >
        {mark}
      </Text>

      {showLogo ? (
        <Image
          source={{
            uri: logoUrl as string,
            // Required by the logo CDN; React Native sends no Referer of its own.
            headers: LOGO_REQUEST_HEADERS,
          }}
          style={[
            StyleSheet.absoluteFill,
            {
              borderRadius: radius,
              // A logo needs room inside the tile; edge-to-edge reads as a cropped
              // screenshot rather than a brand mark.
              margin: Math.max(2, Math.round(size * 0.12)),
            },
          ]}
          // Fitted, never cropped: a squashed logo is worse than the initials it
          // replaced.
          contentFit="contain"
          transition={140}
          // A given URL is immutable, so let the layer below cache hard rather than
          // re-requesting on every mount.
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
    fontFamily: 'Outfit_700Bold',
    textAlign: 'center',
    includeFontPadding: false,
  },
});
