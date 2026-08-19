import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { SvgUri } from 'react-native-svg';
import { useColors } from '@/hooks/useColors';

/**
 * The customer's profile picture.
 *
 * One component, because the same three-way render was being reimplemented at
 * every call site and one of them (Settings) had only ever implemented the
 * initials branch — so the Settings screen showed "Gc" forever even for a
 * customer who had set a photo. That is the bug this consolidates away.
 *
 * The three cases are not interchangeable:
 *   - A DiceBear avatar is an SVG served over HTTP. `expo-image` cannot render
 *     remote SVG, so it needs `SvgUri`.
 *   - An uploaded photo (or a base64 data URL) is a raster image and needs
 *     `expo-image`.
 *   - No avatar at all falls back to initials on the brand fill.
 */
export function Avatar({
  url,
  size,
  fallback,
  radius,
}: {
  url?: string | null;
  size: number;
  /** Initials to show when there is no avatar. */
  fallback: string;
  /** Corner radius. Defaults to a squircle; pass size/2 for a circle. */
  radius?: number;
}) {
  const colors = useColors();
  const borderRadius = radius ?? Math.round(size * 0.28);
  const isSvg = !!url && url.startsWith('http') && url.includes('dicebear');

  if (url && isSvg) {
    return (
      <View style={{ width: size, height: size, borderRadius, overflow: 'hidden' }}>
        <SvgUri width={size} height={size} uri={url} />
      </View>
    );
  }

  if (url) {
    return (
      <Image
        source={{ uri: url }}
        style={{ width: size, height: size, borderRadius }}
        contentFit="cover"
      />
    );
  }

  return (
    <View
      style={[
        styles.fallback,
        { width: size, height: size, borderRadius, backgroundColor: colors.primaryFill },
      ]}
    >
      <Text style={[styles.initials, { color: colors.primaryForeground, fontSize: size * 0.36 }]}>
        {fallback}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fallback: { alignItems: 'center', justifyContent: 'center' },
  initials: { fontFamily: 'Outfit_700Bold' },
});
