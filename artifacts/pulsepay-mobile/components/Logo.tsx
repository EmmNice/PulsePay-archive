import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import Svg, { Rect, Path } from 'react-native-svg';
import { useColors } from '@/hooks/useColors';

function LightningIcon({ size = 32, color = '#2563EB' }: { size?: number; color?: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 36 36" fill="none">
      <Rect width="36" height="36" rx="10" fill={color} />
      <Path
        d="M21 5L10 20H18L15 31L26 16H18L21 5Z"
        fill="white"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

interface LogoProps {
  size?: 'sm' | 'md' | 'lg';
  showText?: boolean;
}

export function Logo({ size = 'md', showText = true }: LogoProps) {
  const colors = useColors();
  const iconSize = size === 'sm' ? 28 : size === 'lg' ? 48 : 36;
  const fontSize = size === 'sm' ? 18 : size === 'lg' ? 28 : 22;

  return (
    <View style={styles.container}>
      <LightningIcon size={iconSize} color={colors.primary} />
      {showText && (
        <Text style={[styles.text, { color: colors.foreground, fontSize }]}>
          Pulse<Text style={{ color: colors.primary }}>Pay</Text>
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  text: {
    fontFamily: 'Outfit_700Bold',
    letterSpacing: -0.5,
  },
});
