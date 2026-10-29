import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { Button } from './Button';
import { SuccessHeader } from './SuccessHeader';
import { CounterpartyLogo } from './CounterpartyLogo';
import { formatCardAmount } from '@/lib/cardFx';
import type { CardNetwork } from '@/lib/counterpartyMark';

export interface CardFundOutcome {
  /** `confirming`: the issuer has the money but has not confirmed the new balance yet. */
  status: 'success' | 'confirming';
  amountNgn: number;
  /** What the card receives when it is a dollar card. */
  amountUsd?: number | null;
  rate?: number | null;
  currency: 'NGN' | 'USD';
  last4: string;
  network: CardNetwork | null;
  at: Date;
}

/** The tick a customer sees after topping up a card, like a bank transfer's success screen. */
export function CardFundResult({ outcome, onDone }: { outcome: CardFundOutcome; onDone: () => void }) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const ok = outcome.status === 'success';
  const received =
    outcome.currency === 'USD' && outcome.amountUsd != null
      ? formatCardAmount(outcome.amountUsd, 'USD')
      : formatCardAmount(outcome.amountNgn, 'NGN');

  const rows: Array<[string, string]> = [
    ['Card', `${outcome.currency} card •••• ${outcome.last4}`],
    ['Card receives', received],
    ['Paid from wallet', formatCardAmount(outcome.amountNgn, 'NGN')],
    ...(outcome.currency === 'USD' && outcome.rate
      ? ([['Rate', `₦${outcome.rate.toLocaleString('en-NG', { maximumFractionDigits: 2 })} / $1`]] as Array<[string, string]>)
      : []),
    ['Date', outcome.at.toLocaleString('en-NG', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })],
    ['Status', ok ? 'Successful' : 'Confirming'],
  ];

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[
        styles.content,
        { paddingTop: insets.top + 60, paddingBottom: Math.max(insets.bottom, 12) + 16 },
      ]}
      showsVerticalScrollIndicator={false}
      testID="card-fund-result"
    >
      <SuccessHeader
        tone={ok ? 'success' : 'pending'}
        title={ok ? 'Card funded' : 'Funding in progress'}
        subtitle={
          ok
            ? `${received} has been added to your card.`
            : 'Your card provider is confirming the new balance. Please do not repeat this top-up.'
        }
      />

      <Text style={[styles.amount, { color: colors.foreground }]}>{received}</Text>

      <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <View style={styles.cardHead}>
          <CounterpartyLogo spec={{ kind: 'card', network: outcome.network, currency: outcome.currency }} size={40} />
          <View style={{ flex: 1 }}>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>Card top-up</Text>
            <Text style={[styles.cardSub, { color: colors.mutedForeground }]}>
              {outcome.currency} virtual card •••• {outcome.last4}
            </Text>
          </View>
        </View>
        {rows.map(([label, value], i) => (
          <View
            key={label}
            style={[
              styles.row,
              { borderTopColor: colors.border },
              i === 0 && { marginTop: 4 },
            ]}
          >
            <Text style={[styles.rowLabel, { color: colors.mutedForeground }]}>{label}</Text>
            <Text
              style={[
                styles.rowValue,
                { color: label === 'Status' ? (ok ? colors.success : colors.warning) : colors.foreground },
              ]}
            >
              {value}
            </Text>
          </View>
        ))}
      </View>

      <Button title="Done" onPress={onDone} style={styles.action} testID="card-fund-done" />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { flexGrow: 1, alignItems: 'center', paddingHorizontal: 24, gap: 10 },
  amount: { fontFamily: 'PlusJakartaSans_800ExtraBold', fontSize: 30, marginTop: 6 },
  card: { width: '100%', borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, padding: 16, marginTop: 14 },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 6 },
  cardTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  cardSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 12,
    paddingVertical: 11,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  rowLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  rowValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, flexShrink: 1, textAlign: 'right' },
  action: { marginTop: 18, width: '100%' },
});
