import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useColors } from '@/hooks/useColors';

function PulsePayMark({
  size = 36,
  colour,
  deep,
}: {
  size?: number;
  colour: string;
  deep: string;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64" fill="none">
      {}
      <Path
        d="M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z"
        fill={deep}
      />
      {}
      <Path d="M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z" fill={colour} />
      {}
      <Path d="M12 47.2 L32 27.2 V43.8 L12 63.8 Z" fill={colour} />
    </Svg>
  );
}

interface LogoProps {
  size?: 'sm' | 'md' | 'lg';
  showText?: boolean;
  onSolid?: boolean;
}

export function Logo({ size = 'md', showText = true, onSolid = false }: LogoProps) {
  const colors = useColors();
  const iconSize = size === 'sm' ? 28 : size === 'lg' ? 48 : 36;
  const fontSize = size === 'sm' ? 18 : size === 'lg' ? 28 : 22;

  const markColour = onSolid ? '#FFFFFF' : colors.primary;
  const markDeep = onSolid ? 'rgba(255,255,255,0.85)' : colors.primaryFill;

  return (
    <View style={styles.container}>
      <PulsePayMark size={iconSize} colour={markColour} deep={markDeep} />
      {showText && (
        <Text
          style={[
            styles.text,
            { color: onSolid ? '#FFFFFF' : colors.foreground, fontSize },
          ]}
          numberOfLines={1}
        >
          Pulse
          <Text style={{ color: onSolid ? '#FFFFFF' : colors.primary }}>Pay</Text>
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
    fontFamily: 'PlusJakartaSans_700Bold',
    letterSpacing: 0,
  },
});
