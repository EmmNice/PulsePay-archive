import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';

/** Transaction PIN, as on Kuda: change it, or reset it if forgotten. */
export default function TransactionPinScreen() {
  const colors = useColors();
  const rows = [
    { key: 'change', icon: 'edit-3' as const, title: 'Change Transaction PIN', sub: 'Confirm with your current PIN and the codes we send you', route: '/pin-change?mode=change' },
    { key: 'reset', icon: 'refresh-cw' as const, title: 'Reset Transaction PIN', sub: 'Forgot it? Reset with a code sent to your email', route: '/pin-change?mode=reset' },
  ];
  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Transaction PIN" />
      <Text style={[styles.lede, { color: colors.mutedForeground }]}>
        Your 4-digit transaction PIN approves every payment. It is not your card PIN. Don&apos;t share it with anyone.
      </Text>
      {rows.map((r) => (
        <TouchableOpacity key={r.key} style={styles.row} onPress={() => router.push(r.route as never)} accessibilityRole="button" testID={`txpin-${r.key}`}>
          <View style={[styles.icon, { backgroundColor: `${colors.primary}18` }]}>
            <Feather name={r.icon} size={16} color={colors.primary} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[styles.title, { color: colors.foreground }]}>{r.title}</Text>
            <Text style={[styles.sub, { color: colors.mutedForeground }]}>{r.sub}</Text>
          </View>
          <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
        </TouchableOpacity>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  lede: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20, paddingHorizontal: 20, paddingBottom: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 20, paddingVertical: 16 },
  icon: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 16 },
  sub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
});
