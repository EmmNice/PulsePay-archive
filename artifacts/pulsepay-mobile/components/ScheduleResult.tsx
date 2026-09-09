import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import { cadencePhrase, type AutoRenewFrequency } from '@/lib/autoRenew';

/**
 * "It's scheduled, and you were not charged."
 *
 * ## Why this is not `PurchaseResult`
 *
 * Nothing was bought. There is no vend, no provider outcome, no meter token, no ledger row and no
 * debit — the wallet is untouched. `PurchaseResult` exists to report what happened to a payment,
 * and every part of it would be either empty or a lie here. Reusing it would also have to answer
 * "how much did this cost" with ₦0, which reads as a failed payment rather than a successful
 * arrangement.
 *
 * ## Why it states the amount and the date this loudly
 *
 * This screen is the entire receipt for a standing instruction. The customer has just granted
 * permission to take money on a date they will not be present for, and the only proof they get
 * that it was recorded correctly is this. The confirmation therefore repeats the figure, the date
 * and the cadence rather than saying "Done".
 *
 * And it says "nothing was charged today" explicitly, because the flow it belongs to exists
 * precisely because customers were being charged when they did not expect to be. Leaving that
 * unstated would rebuild the ambiguity the option was added to remove.
 */
export function ScheduleResult({
  /** What was scheduled — "DStv Padi on 12121213333". */
  summary,
  amount,
  /** When the first debit lands — "8 October". */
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

        {/*
          The commitment, in one sentence, with all three variables in it. Nothing here is
          decoration — it is the only record the customer sees of what they just authorised.
        */}
        <Text style={[styles.body, { color: colors.mutedForeground }]}>
          We'll pay {money} for {summary} on{' '}
          <Text style={{ color: colors.foreground }}>{firstPayment}</Text>, and{' '}
          {cadencePhrase(cadence)} after that.
        </Text>

        {/*
          The reason this option exists, said out loud. Customers reached it because they were
          being charged at a moment they had not chosen.
        */}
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
          {/*
            The escape hatch, because cancelling is the thing somebody who scheduled by mistake
            needs next and it lives on that screen.
          */}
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
  title: { fontFamily: 'Outfit_700Bold', fontSize: 25, marginTop: 6 },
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
