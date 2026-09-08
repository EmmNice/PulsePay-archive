import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import { INDETERMINATE_DEBIT_MESSAGE } from '@/lib/errors';

/**
 * A debit whose outcome is not yet known.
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
 * It is also not styled as an error. Amber, not red, because the payment may well have gone
 * through; the one that prompted this had.
 *
 * ## The voice: PulsePay owns the payment
 *
 * The heading was "Not confirmed yet" over a question-mark glyph, above copy explaining that we had
 * sent the payment somewhere and were waiting to hear back. Together those read as a courier
 * shrugging — a question mark is the punctuation of not knowing, and "not confirmed" describes our
 * internal state rather than the customer's money.
 *
 * A tier-1 bank shows an unsettled payment as IN PROGRESS, with a clock, and carries the
 * uncertainty itself. The honesty rules above are untouched: this still does not claim success, and
 * still offers no "Try again". It simply stops making the customer share our doubt.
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
    /*
     * Scrolls, and clears the bottom inset.
     *
     * The same defect as `PurchaseResult`, and it is worse here. This was a fixed
     * `View` with no scroll container and no bottom padding, so on a small device or
     * at a large system font scale the two actions — the only two offered, because
     * "Try again" is deliberately absent — could sit under the Android navigation
     * bar. This is the screen shown when a debit's outcome is UNKNOWN: if the
     * customer cannot reach "View my transactions", the one route to finding out
     * whether their money moved is the one thing the layout took away.
     */
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[
        styles.content,
        { paddingTop: insets.top + 56, paddingBottom: Math.max(insets.bottom, 12) + 16 },
      ]}
      showsVerticalScrollIndicator={false}
    >
      <View style={[styles.icon, { backgroundColor: `${colors.warning}18` }]}>
        {/*
          A clock, not a question mark. `help-circle` is the glyph for "I do not know" and it was the
          first thing on the screen — the whole page read as confusion before a word had been read.
          A clock says the same true thing, that this is not finished, without the shrug.
        */}
        <Feather name="clock" size={44} color={colors.warning} />
      </View>

      <Text style={[styles.title, { color: colors.foreground }]} testID="text-unconfirmed-title">
        Payment in progress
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
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { flexGrow: 1, alignItems: 'center', paddingHorizontal: 28, gap: 12 },
  icon: { width: 76, height: 76, borderRadius: 24, alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 23, letterSpacing: -0.4, textAlign: 'center' },
  what: { fontFamily: 'Outfit_600SemiBold', fontSize: 15, textAlign: 'center' },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 21, textAlign: 'center' },
  cta: { marginTop: 18, width: '100%' },
  secondary: { paddingVertical: 14 },
  secondaryText: { fontFamily: 'Outfit_600SemiBold', fontSize: 14 },
});
