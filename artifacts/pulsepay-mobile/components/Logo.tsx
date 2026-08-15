import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useColors } from '@/hooks/useColors';

/**
 * The PulsePay symbol — the geometric "P".
 *
 * ## This was a different logo from the web app's
 *
 * Mobile previously drew a LIGHTNING BOLT in a rounded blue square. The web app
 * draws a geometric P. They were not variants of one mark; they were two
 * unrelated logos shipped under one name, so a customer who used both surfaces
 * saw two different companies.
 *
 * The paths below are the same geometry as
 * artifacts/pulsepay-web/src/components/brand/PulsePayMark.tsx, on the same
 * 64×64 viewBox. If the mark ever changes, change it there and mirror it here —
 * React Native cannot import the web component, and there is no shared package
 * for it, so this duplication is structural rather than accidental.
 *
 * Two fills at different lightness, matching the web gradient's read, rather than
 * a literal gradient: `react-native-svg` supports gradients but they cost a defs
 * block and an id-collision risk for a difference invisible at 28–48px.
 */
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
      {/* Bowl of the P, folding right — the deeper plane. */}
      <Path
        d="M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z"
        fill={deep}
      />
      {/* Left face of the arch — the brighter plane. */}
      <Path d="M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z" fill={colour} />
      {/* The descender, giving the P its stem. */}
      <Path d="M12 47.2 L32 27.2 V43.8 L12 63.8 Z" fill={colour} />
    </Svg>
  );
}

interface LogoProps {
  size?: 'sm' | 'md' | 'lg';
  showText?: boolean;
  /**
   * Set when the logo sits on a coral or dark fill.
   *
   * The wordmark is two-tone — "Pulse" in ink, "Pay" in coral — so on a coral
   * background "Pay" would disappear and the logo would read "Pulse". This forces
   * the whole lock-up to solid white, which is the contrasting variant rather
   * than a different logo.
   */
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
          // Both halves of the name must survive a narrow screen; never truncate
          // the wordmark itself.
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
    fontFamily: 'Outfit_700Bold',
    letterSpacing: -0.5,
  },
});
