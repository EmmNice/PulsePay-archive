import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { SvgUri } from 'react-native-svg';
import { useColors } from '@/hooks/useColors';
import { standardAvatarUrl } from '@/lib/profileLogic';

export function Avatar({
  url: storedUrl,
  size,
  fallback,
  radius,
}: {
  url?: string | null;
  size: number;
  fallback: string;
  radius?: number;
}) {
  const colors = useColors();
  const url = standardAvatarUrl(storedUrl);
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
  initials: { fontFamily: 'PlusJakartaSans_700Bold' },
});
