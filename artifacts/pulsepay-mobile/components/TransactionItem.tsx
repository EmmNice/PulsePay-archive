import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { formatDate, formatNaira } from '@/lib/api';
import {
  classifyTransaction,
  parseAmount,
  statusPresentation,
  txSubtitle,
  txTitle,
} from '@/lib/transactionsLogic';
import type { Transaction } from '@/lib/types';

interface TransactionItemProps {
  tx: Transaction;
  myWalletId?: number | null;
  onPress?: () => void;
  /** Row sits inside a grouped card: pad the sides to match the card. */
  inset?: boolean;
  /** Last row of a group: no divider under it. */
  last?: boolean;
}

function TransactionItemComponent({ tx, myWalletId, onPress, inset = false, last = false }: TransactionItemProps) {
  const colors = useColors();

  const meta = classifyTransaction(tx, myWalletId);
  const isCredit = meta.direction === 'in';
  const status = statusPresentation(tx.status);

  const iconName = (meta.icon as keyof typeof Feather.glyphMap) ?? 'activity';
  const iconBg = isCredit ? `${colors.credit}18` : `${colors.destructive}18`;
  const iconColor = isCredit ? colors.credit : colors.destructive;
  const amountColor = isCredit ? colors.credit : colors.foreground;

  const title = txTitle(tx, myWalletId);
  const subtitle = txSubtitle(tx, formatDate(tx.createdAt), myWalletId);
  const amount = parseAmount(tx.amount);

  const Container: React.ComponentType<any> = onPress ? TouchableOpacity : View;

  return (
    <Container
      style={[
        styles.row,
        inset && styles.rowInset,
        { borderBottomColor: colors.border },
        last && styles.rowLast,
      ]}
      onPress={onPress}
      {...(onPress
        ? { activeOpacity: 0.7, accessibilityRole: 'button' as const }
        : {})}
    >
      <View style={[styles.iconWrap, { backgroundColor: iconBg }]}>
        <Feather name={iconName} size={18} color={iconColor} />
      </View>
      <View style={styles.info}>
        <Text style={[styles.desc, { color: colors.foreground }]} numberOfLines={1}>
          {title}
        </Text>
        <Text style={[styles.date, { color: colors.mutedForeground }]} numberOfLines={1}>
          {subtitle}
          {status.tone === 'pending' && ' · Pending'}
          {status.tone === 'destructive' && ` · ${status.label}`}
        </Text>
      </View>
      <Text style={[styles.amount, { color: amountColor }]}>
        {isCredit ? '+' : '-'}
        {formatNaira(amount)}
      </Text>
    </Container>
  );
}

export const TransactionItem = React.memo(
  TransactionItemComponent,
  (prev, next) =>
    prev.tx.id === next.tx.id &&
    prev.tx.status === next.tx.status &&
    prev.tx.amount === next.tx.amount &&
    prev.tx.note === next.tx.note &&
    prev.tx.counterpartyName === next.tx.counterpartyName &&
    prev.myWalletId === next.myWalletId &&
    prev.inset === next.inset &&
    prev.last === next.last,
);

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 14,
  },
  rowInset: { paddingHorizontal: 14 },
  rowLast: { borderBottomWidth: 0 },
  iconWrap: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  info: {
    flex: 1,
    gap: 3,
  },
  desc: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 14.5,
  },
  date: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
  },
  amount:{
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 14,
    flexShrink: 0,
  },
});
