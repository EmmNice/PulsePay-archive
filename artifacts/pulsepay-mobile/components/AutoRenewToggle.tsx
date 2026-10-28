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

export function AutoRenewToggle({
  enabled,
  onToggle,
  frequency,
  onFrequencyChange,
  amount,
  firstRenewal,
  startMode = 'now',
  onStartModeChange,
  customFirstPayment,
  onPickDate,
  summary,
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
  customFirstPayment?: string | null;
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
              :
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
            {}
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

          {}
          {onStartModeChange && firstRenewal ? (
            <View style={styles.startRow}>
              <Text style={[styles.startLabel, { color: colors.mutedForeground }]}>
                First payment
              </Text>
              <View style={styles.freqRow}>
                {([
                  { mode: 'now' as const, label: 'Today' },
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

          {}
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
  title: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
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
