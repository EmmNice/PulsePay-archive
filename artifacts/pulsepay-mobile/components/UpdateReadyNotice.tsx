import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { isUpdateReady, onUpdateReady } from '@/lib/updateReady';
import { applyPendingUpdate } from '@/hooks/useOtaUpdates';

export function UpdateReadyNotice() {
  const colors = useColors();
  const [ready, setReady] = useState(isUpdateReady);
  const [dismissed, setDismissed] = useState(false);
  const [restarting, setRestarting] = useState(false);

  useEffect(() => onUpdateReady(() => setReady(true)), []);

  if (!ready || dismissed) return null;

  return (
    <View
      style={[
        styles.row,
        { backgroundColor: `${colors.primary}12`, borderColor: `${colors.primary}40`, borderRadius: colors.radius },
      ]}
      testID="update-ready-notice"
    >
      <Feather name="download" size={16} color={colors.primary} />
      <View style={styles.copy}>
        <Text style={[styles.title, { color: colors.foreground }]}>Update ready</Text>
        <Text style={[styles.body, { color: colors.mutedForeground }]}>
          Restart PulsePay to get the latest version. It takes a second.
        </Text>
      </View>

      <TouchableOpacity
        onPress={() => {
          setRestarting(true);
          void applyPendingUpdate();
        }}
        disabled={restarting}
        style={[styles.cta, { borderColor: colors.primary, opacity: restarting ? 0.5 : 1 }]}
        accessibilityRole="button"
        accessibilityLabel="Restart PulsePay to apply the update"
      >
        <Text style={[styles.ctaText, { color: colors.primary }]}>
          {restarting ? 'Restarting…' : 'Restart'}
        </Text>
      </TouchableOpacity>

      {}
      <TouchableOpacity
        onPress={() => setDismissed(true)}
        hitSlop={10}
        accessibilityRole="button"
        accessibilityLabel="Dismiss"
      >
        <Feather name="x" size={16} color={colors.mutedForeground} />
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  copy: { flex: 1, gap: 1 },
  title: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 16 },
  cta: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, borderWidth: 1.2 },
  ctaText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
});
