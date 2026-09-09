import React from 'react';
import { StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import {
  AUTO_RENEW_FREQUENCIES,
  cadencePhrase,
  type AutoRenewFrequency,
  type AutoRenewStartMode,
} from '@/lib/autoRenew';
import { FREQUENCY_LABELS } from '@/lib/subscriptionsLogic';

/**
 * "Repeat this automatically" — offered on the bill screens, above the pay button.
 *
 * ## Why it is offered here rather than only in Subscriptions
 *
 * A customer decides they want airtime every month at the moment they are buying airtime, not
 * later in a settings screen they have to find. The Subscriptions screen's own create form
 * asks for a name, an amount and a date with no biller at all — so a subscription made there
 * can only ever be a reminder, never a delivery. Every delivering subscription starts here.
 *
 * ## Why the copy is explicit about the debit
 *
 * This grants standing permission to take money on a schedule. The row therefore states what
 * will be debited and when, in naira, rather than saying "auto-renew" and leaving the
 * customer to infer the commitment. A recurring mandate agreed to by accident is the
 * complaint this wording exists to prevent.
 */
export function AutoRenewToggle({
  enabled,
  onToggle,
  frequency,
  onFrequencyChange,
  amount,
  /**
   * When the first AUTOMATIC payment lands — "8 October". Distinct from the payment being made
   * right now, which is what the customer is already looking at a Pay button for.
   */
  firstRenewal,
  /**
   * Whether the first payment is today or on `firstRenewal`.
   *
   * ## Why this choice exists
   *
   * Reported as: "if I try to put automatic subscription for next month it doesn't work instead I
   * pay immediately." That was an accurate description of the only flow there was. Auto-renew rode
   * on a purchase, so the pay button was the mandatory carrier for the mandate, and a customer who
   * wanted "start next month" had no way to say so — the Subscriptions screen's own sheet told
   * them to "switch on auto-renew before you pay".
   *
   * `later` sets the mandate up and takes NOTHING today. The server already supported it: the
   * create route only bills the first cycle when `nextPaymentDate <= now`, so a future-dated
   * subscription touches no money and waits for the biller. Nothing needed to change there — the
   * app simply never offered it.
   */
  startMode = 'now',
  onStartModeChange,
  /**
   * The date the customer picked for the first payment, if they picked one.
   *
   * Null means "use the computed date for the chosen interval". Set, it overrides it — which is the
   * whole point: the commonest reason to schedule a bill is that the current one expires on a
   * particular day, and neither "today" nor "one interval from today" is that day.
   */
  customFirstPayment,
  onPickDate,
  /** What the renewal buys — "1.5GB to 0803 123 4567". */
  summary,
  /**
   * Set when the current selection cannot be renewed, with the reason. The switch is hidden
   * rather than shown disabled: a dead control with no explanation reads as a broken app, and
   * this state is normal (nothing chosen yet), not an error.
   */
  unavailableReason,
}: {
  enabled: boolean;
  onToggle: (next: boolean) => void;
  frequency: AutoRenewFrequency;
  onFrequencyChange: (f: AutoRenewFrequency) => void;
  amount: number;
  firstRenewal?: string | null;
  startMode?: AutoRenewStartMode;
  onStartModeChange?: (next: AutoRenewStartMode) => void;
  /** A human-readable form of the chosen date — "12 October" — or null when none is chosen. */
  customFirstPayment?: string | null;
  /** Opens the caller's date picker. Omitted, the "Pick a date" option is not offered. */
  onPickDate?: () => void;
  summary?: string | null;
  unavailableReason?: string | null;
}) {
  const colors = useColors();

  if (unavailableReason) return null;

  const money = `₦${amount.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const cadence = cadencePhrase(frequency);

  return (
    <View
      style={[
        styles.wrap,
        {
          backgroundColor: enabled ? `${colors.primary}0F` : colors.card,
          borderColor: enabled ? colors.primary : colors.border,
        },
      ]}
      testID="auto-renew"
    >
      <View style={styles.head}>
        <View style={[styles.icon, { backgroundColor: `${colors.primary}1F` }]}>
          <Feather name="repeat" size={15} color={colors.primary} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={[styles.title, { color: colors.foreground }]}>Repeat automatically</Text>
          <Text style={[styles.hint, { color: colors.mutedForeground }]}>
            {!enabled
              ? 'Turn on to buy this again on a schedule.'
              : /*
                 * Names the debit, the cadence AND when the first one lands — differently for
                 * each start mode, because the two are genuinely different commitments.
                 *
                 * Saying only "every month" is what let "I wanted next month" and "I was charged
                 * now" both be true at once. See `describeFirstRenewal`.
                 */
                startMode === 'later' && (customFirstPayment ?? firstRenewal)
                ? `Nothing is charged today. We'll debit ${money} on ${customFirstPayment ?? firstRenewal} and ${cadence} after that, and buy this for you.`
                : firstRenewal
                  ? `You pay ${money} now. After that we'll debit ${money} ${cadence}, starting ${firstRenewal}, and buy this for you.`
                  : `We'll debit ${money} from your wallet ${cadence} and buy this for you.`}
          </Text>
        </View>
        <Switch
          value={enabled}
          onValueChange={onToggle}
          trackColor={{ false: colors.muted, true: colors.primary }}
          thumbColor={colors.background}
          ios_backgroundColor={colors.muted}
          accessibilityLabel="Repeat this purchase automatically"
        />
      </View>

      {enabled && (
        <>
          <View style={styles.freqRow}>
            {/*
              All four intervals, from the shared list.
              It was a hardcoded `['weekly','monthly']`, which is why a customer whose bouquet runs
              out every fortnight had no way to say so. Rendering from AUTO_RENEW_FREQUENCIES means
              adding one is a single edit in lib/autoRenew.ts rather than three.
            */}
            {AUTO_RENEW_FREQUENCIES.map((f) => {
              const active = frequency === f;
              return (
                <TouchableOpacity
                  key={f}
                  style={[
                    styles.freqChip,
                    {
                      backgroundColor: active ? colors.primary : 'transparent',
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                  onPress={() => onFrequencyChange(f)}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  testID={`auto-renew-${f}`}
                >
                  <Text
                    style={[
                      styles.freqText,
                      { color: active ? colors.primaryForeground : colors.foreground },
                    ]}
                  >
                    {FREQUENCY_LABELS[f]}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          {/*
            ── FIRST PAYMENT: TODAY, OR THE RENEWAL DATE ─────────────────────────
            The control that was missing. Offered only when the caller supports scheduling
            without a purchase (it passes `onStartModeChange`) and a date can actually be
            named, so a screen that has not adopted it behaves exactly as before.
          */}
          {onStartModeChange && firstRenewal ? (
            <View style={styles.startRow}>
              <Text style={[styles.startLabel, { color: colors.mutedForeground }]}>
                First payment
              </Text>
              <View style={styles.freqRow}>
                {([
                  { mode: 'now' as const, label: 'Today' },
                  /*
                    The computed date for the chosen interval, and then — when the caller supplies a
                    picker — whatever the customer chose instead. Showing the chosen date IN the
                    chip rather than behind a separate control is what makes it obvious which one is
                    active; a "Pick a date" button that stays looking the same after you pick one
                    leaves you unsure whether it took.
                  */
                  { mode: 'later' as const, label: customFirstPayment ?? firstRenewal },
                ]).map(({ mode, label }) => {
                  const active = startMode === mode;
                  return (
                    <TouchableOpacity
                      key={mode}
                      style={[
                        styles.freqChip,
                        {
                          backgroundColor: active ? colors.primary : 'transparent',
                          borderColor: active ? colors.primary : colors.border,
                        },
                      ]}
                      onPress={() => onStartModeChange(mode)}
                      activeOpacity={0.8}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      accessibilityLabel={
                        mode === 'now'
                          ? `Pay ${money} today and repeat ${cadence}`
                          : `Pay nothing today, first payment on ${label}`
                      }
                      testID={`auto-renew-start-${mode}`}
                    >
                      <Text
                        style={[
                          styles.freqText,
                          { color: active ? colors.primaryForeground : colors.foreground },
                        ]}
                      >
                        {label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
              {onPickDate && startMode === 'later' ? (
                <TouchableOpacity onPress={onPickDate} accessibilityRole="button" testID="auto-renew-pick-date">
                  <Text style={[styles.pickDate, { color: colors.primary }]}>
                    {customFirstPayment ? 'Change the date' : 'Or pick a different date'}
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ) : null}

          {summary ? (
            <Text style={[styles.summary, { color: colors.mutedForeground }]} numberOfLines={2}>
              {summary}
            </Text>
          ) : null}

          {/*
            The escape hatch, stated up front. Somebody agreeing to a recurring debit needs to
            know how to stop it BEFORE they agree, not after the first one lands.
          */}
          <Text style={[styles.summary, { color: colors.mutedForeground }]}>
            You can turn this off any time under Subscriptions.
          </Text>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { borderRadius: 18, borderWidth: 1.5, padding: 14, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 32, height: 32, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'Outfit_600SemiBold', fontSize: 14.5 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17, marginTop: 2 },
  freqRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  startRow: { gap: 8 },
  startLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5, letterSpacing: 0.2 },
  pickDate: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11.5,
    marginTop: 2,
    textDecorationLine: 'underline',
  },
  freqChip: {
    paddingHorizontal: 14,
    height: 34,
    borderRadius: 17,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  freqText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  summary: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 16 },
});
