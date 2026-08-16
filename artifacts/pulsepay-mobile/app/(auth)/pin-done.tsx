import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import { Banner } from '@/components/StateViews';

/**
 * Confirmation after setting or changing the transaction PIN.
 *
 * Exists mainly to carry the transfer hold. Changing a PIN pauses outgoing money
 * for 12 hours, and the server returns that message; dropping the customer back on
 * the dashboard without it means they discover the restriction later, when a
 * payment is refused, with no way to connect the two.
 */
export default function PinDoneScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ changed?: string; holdMessage?: string }>();

  const changed = params.changed === '1';
  const holdMessage = typeof params.holdMessage === 'string' ? params.holdMessage : '';

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: colors.background,
          paddingTop: insets.top + 56,
          paddingBottom: insets.bottom + 24,
        },
      ]}
    >
      <View style={styles.body}>
        <View style={[styles.badge, { backgroundColor: `${colors.success}18` }]}>
          <Feather name="check" size={32} color={colors.success} />
        </View>

        <Text style={[styles.title, { color: colors.foreground }]}>
          {changed ? 'PIN updated' : 'PIN set'}
        </Text>
        <Text style={[styles.message, { color: colors.mutedForeground }]}>
          {changed
            ? 'Use your new PIN to authorise payments from now on.'
            : 'Use this PIN to authorise payments. Never share it with anyone, including PulsePay staff.'}
        </Text>

        {holdMessage ? (
          <Banner
            tone="warning"
            title="Outgoing payments are paused"
            message={holdMessage}
          />
        ) : null}
      </View>

      <Button title="Done" onPress={() => router.replace('/(tabs)')} size="lg" />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, paddingHorizontal: 24, justifyContent: 'space-between' },
  body: { alignItems: 'center', gap: 12 },
  badge: {
    width: 74,
    height: 74,
    borderRadius: 37,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 22, marginTop: 4 },
  message: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
});
