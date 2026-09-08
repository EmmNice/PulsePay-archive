import React from 'react';
import { StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import type { AutoRenewFrequency } from '@/lib/autoRenew';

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
  summary?: string | null;
  unavailableReason?: string | null;
}) {
  const colors = useColors();

  if (unavailableReason) return null;

  const money = `₦${amount.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const cadence = frequency === 'weekly' ? 'every week' : 'every month';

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
            {enabled
              ? /*
                 * Names the debit, the cadence AND the date the first automatic one lands.
                 *
                 * The date is what stops this being read as "pay next month instead of now".
                 * The payment on this screen still happens today — auto-renew rides on it —
                 * and a customer who thought they were scheduling INSTEAD of paying is the
                 * complaint this sentence exists to prevent. See `describeFirstRenewal`.
                 */
                firstRenewal
                  ? `You pay ${money} now. After that we'll debit ${money} ${cadence}, starting ${firstRenewal}, and buy this for you.`
                  : `We'll debit ${money} from your wallet ${cadence} and buy this for you.`
              : 'Turn on to buy this again on a schedule.'}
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
            {(['weekly', 'monthly'] as const).map((f) => {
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
                    {f === 'weekly' ? 'Weekly' : 'Monthly'}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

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
  freqRow: { flexDirection: 'row', gap: 8 },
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
