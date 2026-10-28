import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';

/**
 * Flat, cardless list primitives for menu screens (Services, My account).
 *
 * Rows sit directly on the screen background, separated by hairlines that start after the icon,
 * the way a native settings list does. Nothing is boxed, so the screen reads as one surface.
 */

export function MenuSectionHeader({ title }: { title: string }) {
  const colors = useColors();
  return <Text style={[styles.header, { color: colors.mutedForeground }]}>{title}</Text>;
}

export function MenuRow({
  icon,
  label,
  description,
  value,
  onPress,
  last = false,
  tone = 'default',
  testID,
}: {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  description?: string;
  /** Right-aligned value shown before the arrow, e.g. a tier or a status. */
  value?: string;
  onPress: () => void;
  last?: boolean;
  tone?: 'default' | 'destructive';
  testID?: string;
}) {
  const colors = useColors();
  const ink = tone === 'destructive' ? colors.destructive : colors.foreground;
  const iconColour = tone === 'destructive' ? colors.destructive : colors.primary;
  return (
    <TouchableOpacity
      onPress={onPress}
      activeOpacity={0.6}
      accessibilityRole="button"
      accessibilityLabel={description ? `${label}. ${description}` : label}
      style={styles.row}
      testID={testID}
    >
      <View style={[styles.icon, { backgroundColor: tone === 'destructive' ? `${colors.destructive}12` : colors.accent }]}>
        <Feather name={icon} size={18} color={iconColour} />
      </View>
      <View style={[styles.body, !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border }]}>
        <View style={styles.text}>
          <Text style={[styles.label, { color: ink }]} numberOfLines={1}>{label}</Text>
          {description ? (
            <Text style={[styles.description, { color: colors.mutedForeground }]} numberOfLines={1}>{description}</Text>
          ) : null}
        </View>
        {value ? <Text style={[styles.value, { color: colors.mutedForeground }]} numberOfLines={1}>{value}</Text> : null}
        {tone === 'default' ? <Feather name="chevron-right" size={18} color={colors.mutedForeground} /> : null}
      </View>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  header: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 12,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    marginTop: 28,
    marginBottom: 4,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 60 },
  icon: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  body: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, alignSelf: 'stretch', paddingVertical: 14 },
  text: { flex: 1, gap: 2 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  description: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  value: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, maxWidth: 140 },
});
