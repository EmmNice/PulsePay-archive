import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import { cadencePhrase, type AutoRenewFrequency } from '@/lib/autoRenew';

export function ScheduleResult({
  summary,
  amount,
  firstPayment,
  cadence,
}: {
  summary: string;
  amount: number;
  firstPayment: string;
  cadence: AutoRenewFrequency;
}) {
  const colors = useColors();
  const money = `\u20a6${amount.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={styles.content}>
        <View style={[styles.mark, { backgroundColor: `${colors.primary}1F` }]}>
          <Feather name="calendar" size={34} color={colors.primary} />
        </View>

        <Text style={[styles.title, { color: colors.foreground }]}>Scheduled</Text>

        {}
        <Text style={[styles.body, { color: colors.mutedForeground }]}>
          We'll pay {money} for {summary} on{' '}
          <Text style={{ color: colors.foreground }}>{firstPayment}</Text>, and{' '}
          {cadencePhrase(cadence)} after that.
        </Text>

        {}
        <View
          style={[
            styles.note,
            { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius },
          ]}
        >
          <Feather name="check-circle" size={15} color={colors.primary} />
          <Text style={[styles.noteText, { color: colors.mutedForeground }]}>
            Nothing was charged today. Make sure your wallet has {money} by {firstPayment} — we'll
            remind you the day before.
          </Text>
        </View>

        <View style={styles.actions}>
          <Button
            title="View subscriptions"
            size="lg"
            onPress={() => router.replace('/subscriptions')}
          />
          {}
          <Button title="Done" variant="ghost" size="lg" onPress={() => router.replace('/(tabs)')} />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 28, gap: 12 },
  mark: { width: 82, height: 82, borderRadius: 28, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 25, marginTop: 6 },
  body: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
  note: {
    width: '100%',
    padding: 14,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    marginTop: 6,
  },
  noteText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  actions: { width: '100%', marginTop: 16, gap: 8 },
});
