import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import { INDETERMINATE_DEBIT_MESSAGE } from '@/lib/errors';

/**
 * "We sent your payment and did not get an answer back."
 *
 * ## The third outcome
 *
 * A customer bought ₦200 of airtime, entered their PIN, and the screen never changed. The
 * purchase had SUCCEEDED — debited, delivered, `completed` in the ledger, HTTP 201 sent — and
 * the response was lost in transit. The app had no state for that, so it showed nothing.
 *
 * After a debit is sent there are three outcomes, not two: succeeded, failed, and unknown.
 * Reporting the third as either of the first two is the actual harm. Guessing "failed" invites
 * a retry that debits twice; guessing "succeeded" hides a real failure. Before this existed,
 * the app would have fallen through to the generic bill copy — "if you were debited, the
 * amount is returned automatically" — which for that customer was flatly false.
 *
 * ## Why one component instead of a branch on each screen
 *
 * Airtime, data, electricity and cable all debit through the same PIN step, and each had its
 * own error handling. Writing this per screen would mean four chances to word it differently,
 * and the wrong wording here is not cosmetic — it is the difference between a customer waiting
 * calmly and a customer paying twice. So the sentence and the available actions are defined
 * once.
 *
 * ## Why there is no "Try again"
 *
 * Deliberate, and the most important decision in the file. Retrying while the outcome is
 * unknown is precisely what turns one debit into two. The two honest actions are to look at
 * the ledger, which holds the truth, or to leave — so those are the only two offered.
 *
 * It is also not styled as an error. Amber, not red, and "Not confirmed yet" rather than
 * "Failed", because the payment may well have gone through; the one that prompted this had.
 */
export function UnconfirmedDebit({
  /** What was attempted, in the customer's words. e.g. "₦200 Airtel airtime for 0912…". */
  what,
}: {
  what?: string;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();

  return (
    <View style={[styles.wrap, { backgroundColor: colors.background, paddingTop: insets.top + 56 }]}>
      <View style={[styles.icon, { backgroundColor: `${colors.warning}18` }]}>
        <Feather name="help-circle" size={44} color={colors.warning} />
      </View>

      <Text style={[styles.title, { color: colors.foreground }]} testID="text-unconfirmed-title">
        Not confirmed yet
      </Text>

      {what ? (
        <Text style={[styles.what, { color: colors.foreground }]} numberOfLines={2}>
          {what}
        </Text>
      ) : null}

      <Text style={[styles.body, { color: colors.mutedForeground }]}>
        {INDETERMINATE_DEBIT_MESSAGE}
      </Text>

      <Button
        title="View my transactions"
        onPress={() => router.replace('/transactions')}
        style={styles.cta}
        testID="button-unconfirmed-transactions"
      />

      <TouchableOpacity onPress={() => router.replace('/(tabs)')} style={styles.secondary}>
        <Text style={[styles.secondaryText, { color: colors.mutedForeground }]}>Back to home</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, alignItems: 'center', paddingHorizontal: 28, gap: 12 },
  icon: { width: 76, height: 76, borderRadius: 24, alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 23, letterSpacing: -0.4, textAlign: 'center' },
  what: { fontFamily: 'Outfit_600SemiBold', fontSize: 15, textAlign: 'center' },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 21, textAlign: 'center' },
  cta: { marginTop: 18, width: '100%' },
  secondary: { paddingVertical: 14 },
  secondaryText: { fontFamily: 'Outfit_600SemiBold', fontSize: 14 },
});
