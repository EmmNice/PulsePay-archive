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

export function ProviderMark({
  id,
  kind = 'network',
  size = 40,
  selected = false,
}: {
  id: string;
  kind?: BillerKind;
  size?: number;
  selected?: boolean;
}) {
  const brand: ProviderBrand = brandFor(id) ?? fallbackBrand(id, kind);

  const brandIndex = useBillerBrands();
  const { effective } = useThemePreference();
  const logoUrl = logoUrlFor(id, brandIndex, effective === 'dark' ? 'dark' : 'light');

  const [logoFailed, setLogoFailed] = useState(false);
  const showLogo = !!logoUrl && !logoFailed;

  return (
    <View
      style={[
        styles.tile,
        {
          width: size,
          height: size,
          borderRadius: Math.round(size * 0.28),
          backgroundColor: brand.bg,
        },
        selected && { borderWidth: 2, borderColor: brand.bg },
      ]}
      accessible
      accessibilityLabel={brand.label}
    >
      {}
      <Text
        numberOfLines={1}
        style={[
          styles.mark,
          {
            color: brand.fg,
            fontSize: markFontSize(brand.mark, size),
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
            headers: LOGO_REQUEST_HEADERS,
          }}
          style={[
            StyleSheet.absoluteFill,
            {
              borderRadius: Math.round(size * 0.28),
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
