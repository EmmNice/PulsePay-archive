import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View, type ViewStyle } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';

/** A titled card, used for every block on the Money Manager screens. */
export function Section({
  title,
  actionLabel,
  onAction,
  children,
  style,
  testID,
}: {
  title?: string;
  actionLabel?: string;
  onAction?: () => void;
  children: React.ReactNode;
  style?: ViewStyle;
  testID?: string;
}) {
  const colors = useColors();
  return (
    <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }, style]} testID={testID}>
      {title ? (
        <View style={styles.head}>
          <Text style={[styles.title, { color: colors.foreground }]}>{title}</Text>
          {actionLabel && onAction ? (
            <TouchableOpacity onPress={onAction} hitSlop={8} accessibilityRole="button" style={styles.action}>
              <Text style={[styles.actionText, { color: colors.primary }]}>{actionLabel}</Text>
              <Feather name="chevron-right" size={15} color={colors.primary} />
            </TouchableOpacity>
          ) : null}
        </View>
      ) : null}
      {children}
    </View>
  );
}

/** A label and an amount on one line. */
export function AmountRow({ label, value, tone, hint }: { label: string; value: string; tone?: string; hint?: string }) {
  const colors = useColors();
  return (
    <View style={styles.row}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={[styles.rowLabel, { color: colors.foreground }]} numberOfLines={1}>{label}</Text>
        {hint ? <Text style={[styles.rowHint, { color: colors.mutedForeground }]} numberOfLines={1}>{hint}</Text> : null}
      </View>
      <Text style={[styles.rowValue, { color: tone ?? colors.foreground }]}>{value}</Text>
    </View>
  );
}

export const mmText = StyleSheet.create({
  muted: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
  body: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14, lineHeight: 20 },
  strong: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12, letterSpacing: 0.3 },
});

const styles = StyleSheet.create({
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 16 },
  action: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  actionText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  rowLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
  rowHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 2 },
  rowValue: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14 },
});
