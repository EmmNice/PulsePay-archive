import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import { formatNaira } from '@/lib/api';
import { TIER_DISPLAY, type KycTier } from '@/lib/kyc';

/**
 * Outcome screen for a completed KYC step.
 *
 * `pending` exists because two of the three steps can legitimately end in "we
 * have it, it is not decided yet": Tier 2 when the provider defers to its webhook,
 * and Tier 3 always, since a person reviews the document. Presenting either as
 * "Verified" would be untrue and would send the customer to try a feature that is
 * still locked; presenting them as failures would make them submit again and
 * create duplicates. So the state is shown as its own thing.
 */
export default function KycOutcomeScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{
    tier?: string;
    pending?: string;
    note?: string;
  }>();

  const tier = Number(params.tier ?? '1') as KycTier;
  const isPending = params.pending === '1';
  const note = typeof params.note === 'string' ? params.note : '';
  const display = TIER_DISPLAY[tier] ?? TIER_DISPLAY[1];

  const accent = isPending ? colors.warning : colors.success;

  return (
    <View
      style={[
        styles.flex,
        {
          backgroundColor: colors.background,
          paddingTop: insets.top + 48,
          paddingBottom: insets.bottom + 24,
        },
      ]}
    >
      <View style={styles.body}>
        <View style={[styles.badge, { backgroundColor: `${accent}18` }]}>
          <Feather
            name={isPending ? 'clock' : 'check'}
            size={34}
            color={accent}
          />
        </View>

        <Text style={[styles.title, { color: colors.foreground }]}>
          {isPending ? 'Submitted for review' : `${display.label} unlocked`}
        </Text>

        <Text style={[styles.message, { color: colors.mutedForeground }]}>
          {note ||
            (isPending
              ? 'We will let you know as soon as this is confirmed. You do not need to submit it again.'
              : 'Your new limits are active straight away.')}
        </Text>

        {!isPending ? (
          <View
            style={[
              styles.limits,
              {
                backgroundColor: colors.card,
                borderColor: colors.border,
                borderRadius: colors.radius,
              },
            ]}
          >
            <Row label="Per transfer" value={formatNaira(display.perTransaction)} />
            <Row label="Daily" value={formatNaira(display.daily)} />
            <Row label="Balance cap" value={formatNaira(display.balanceCap)} />
          </View>
        ) : null}
      </View>

      <View style={styles.actions}>
        <Button
          title="Back to verification"
          variant="outline"
          onPress={() => router.replace('/kyc')}
        />
        <Button title="Done" onPress={() => router.replace('/(tabs)')} size="lg" />
      </View>
    </View>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  const colors = useColors();
  return (
    <View style={styles.row}>
      <Text style={[styles.rowLabel, { color: colors.mutedForeground }]}>
        {label}
      </Text>
      <Text style={[styles.rowValue, { color: colors.foreground }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, paddingHorizontal: 24, justifyContent: 'space-between' },
  body: { alignItems: 'center', gap: 14, paddingTop: 24 },
  badge: {
    width: 78,
    height: 78,
    borderRadius: 39,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontFamily: 'Outfit_700Bold',
    fontSize: 22,
    textAlign: 'center',
    marginTop: 4,
  },
  message: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
  limits: {
    alignSelf: 'stretch',
    marginTop: 10,
    padding: 14,
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  row: { flexDirection: 'row', justifyContent: 'space-between' },
  rowLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  rowValue: { fontFamily: 'Outfit_600SemiBold', fontSize: 13.5 },
  actions: { gap: 10 },
});
