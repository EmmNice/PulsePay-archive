import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { MerchantMark } from '@/components/MerchantMark';
import { CounterpartyLogo } from '@/components/CounterpartyLogo';
import type { CardNetwork } from '@/lib/counterpartyMark';

function cardScheme(network?: string | null): CardNetwork | null {
  const n = String(network ?? '').trim().toUpperCase();
  return n === 'VISA' || n === 'MASTERCARD' || n === 'VERVE' ? n : null;
}
import { formatCardAmount } from '@/lib/cardFx';
import {
  merchantFromSummary,
  ownOperationLabel,
  transactionTitle,
  type CardTransaction,
} from '@/lib/cardMerchants';

export interface CardSubscriptionSummary {
  merchantKey: string;
  label: string;
  logoUrl: string | null;
  cardId: string | null;
  currency: string;
  lastAmount: string;
  lastChargedAt: string | null;
  chargeCount: number;
}

function shortDay(iso: string | null | undefined): string | null {
  if (!iso) return null;
  return new Date(iso).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' });
}

/**
 * One card transaction: logo, merchant, date, amount. Money in is green with a plus; money out is
 * the text colour with a minus. A pending or failed payment says so under its amount.
 */
export function CardTransactionRow({
  tx,
  network,
  onPress,
  last,
}: {
  tx: CardTransaction;
  network?: string | null;
  onPress?: () => void;
  last?: boolean;
}) {
  const colors = useColors();
  const title = transactionTitle(tx);
  const own = ownOperationLabel(tx);
  const amount = Math.abs(Number(tx.amount) || 0);
  const incoming = tx.type === 'CREDIT' || tx.status === 'REVERSED';
  const settled = tx.status === 'SUCCESS';
  const failed = /FAIL|DECLIN/i.test(tx.status);

  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={!onPress}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${incoming ? 'received' : 'paid'} ${formatCardAmount(amount, tx.currency)}`}
      style={[styles.row, !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border }]}
    >
      {own ? (
        // Funding, withdrawals and fees on the card itself carry the card's scheme logo.
        cardScheme(network) ? (
          <CounterpartyLogo spec={{ kind: 'card', network: cardScheme(network) }} size={40} />
        ) : (
          <View style={[styles.icon, { backgroundColor: colors.secondary }]}>
            <Feather name={own.icon} size={18} color={colors.foreground} />
          </View>
        )
      ) : (
        <MerchantMark merchant={tx.merchant} title={title} size={40} network={network} />
      )}
      <View style={styles.body}>
        <Text style={[styles.title, { color: colors.foreground }]} numberOfLines={1}>{title}</Text>
        <Text style={[styles.sub, { color: colors.mutedForeground }]} numberOfLines={1}>{shortDay(tx.createdAt) ?? ''}</Text>
      </View>
      <View style={styles.end}>
        <Text style={[styles.amount, { color: incoming ? colors.credit : colors.foreground }, failed && styles.struck]}>
          {incoming ? '+' : '−'}{formatCardAmount(amount, tx.currency)}
        </Text>
        {!settled ? (
          <Text style={[styles.status, { color: failed ? colors.destructive : colors.warning }]}>
            {failed ? 'Failed' : tx.status === 'REVERSED' ? 'Reversed' : 'Pending'}
          </Text>
        ) : null}
      </View>
    </TouchableOpacity>
  );
}

/** One subscription a card pays: logo, merchant, when it last charged, and how much. */
export function CardSubscriptionRow({
  sub,
  network,
  onPress,
  last,
}: {
  sub: CardSubscriptionSummary;
  network?: string | null;
  onPress?: () => void;
  last?: boolean;
}) {
  const colors = useColors();
  const when = shortDay(sub.lastChargedAt);
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={!onPress}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={`${sub.label}, ${formatCardAmount(Number(sub.lastAmount), sub.currency)}`}
      style={[styles.row, !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border }]}
    >
      <MerchantMark merchant={merchantFromSummary(sub)} title={sub.label} size={40} network={network} />
      <View style={styles.body}>
        <Text style={[styles.title, { color: colors.foreground }]} numberOfLines={1}>{sub.label}</Text>
        <Text style={[styles.sub, { color: colors.mutedForeground }]} numberOfLines={1}>
          {when ? `Last charged ${when}` : 'Recurring'}
        </Text>
      </View>
      <View style={styles.endRow}>
        <Text style={[styles.amount, { color: colors.foreground }]}>{formatCardAmount(Number(sub.lastAmount) || 0, sub.currency)}</Text>
        <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
      </View>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 13, paddingHorizontal: 14 },
  icon: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  body: { flex: 1, minWidth: 0, gap: 2 },
  title: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  sub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  end: { alignItems: 'flex-end', gap: 2 },
  endRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  amount: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  struck: { textDecorationLine: 'line-through' },
  status: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5 },
});
