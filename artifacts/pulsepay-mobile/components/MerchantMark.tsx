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

export function MerchantMark({
  merchant,
  title,
  size = 44,
}: {
  merchant: CardTransactionMerchant | null | undefined;
  title: string;
  size?: number;
}) {
  const { effective } = useThemePreference();
  const logoUrl = merchantLogoUrl(merchant, effective === 'dark' ? 'dark' : 'light');

  const [logoFailed, setLogoFailed] = useState(false);
  const showLogo = !!logoUrl && !logoFailed;

  const tile = merchantTile(merchant);
  const mark = merchant?.mark?.trim() || initialsFor(title);
  const radius = Math.round(size * 0.28);

  return (
    <View
      style={[
        styles.tile,
        {
          width: size,
          height: size,
          borderRadius: radius,
          backgroundColor: tile.bg,
        },
      ]}
      accessible
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Text
        numberOfLines={1}
        style={[
          styles.mark,
          {
            color: tile.fg,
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
            headers: LOGO_REQUEST_HEADERS,
          }}
          style={[
            StyleSheet.absoluteFill,
            {
              borderRadius: radius,
              margin: Math.max(2, Math.round(size * 0.12)),
            },
          ]}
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
