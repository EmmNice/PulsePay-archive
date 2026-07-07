import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { formatDate, formatNaira } from '@/lib/api';
import type { Transaction } from '@/lib/types';

interface TransactionItemProps {
  tx: Transaction;
}

export function TransactionItem({ tx }: TransactionItemProps) {
  const colors = useColors();
  const isCredit = tx.type === 'credit';

  const iconName: keyof typeof Feather.glyphMap = isCredit
    ? 'arrow-down-left'
    : 'arrow-up-right';

  const iconBg = isCredit
    ? `${colors.success}18`
    : `${colors.destructive}18`;

  const iconColor = isCredit ? colors.success : colors.destructive;

  const amountColor = isCredit ? colors.success : colors.destructive;

  const description =
    tx.description ||
    tx.narration ||
    (isCredit ? tx.senderName : tx.recipientName) ||
    'Transaction';

  return (
    <View style={[styles.row, { borderBottomColor: colors.border }]}>
      <View style={[styles.iconWrap, { backgroundColor: iconBg, borderRadius: 12 }]}>
        <Feather name={iconName} size={18} color={iconColor} />
      </View>
      <View style={styles.info}>
        <Text style={[styles.desc, { color: colors.foreground }]} numberOfLines={1}>
          {description}
        </Text>
        <Text style={[styles.date, { color: colors.mutedForeground }]}>
          {formatDate(tx.createdAt)}
          {tx.status === 'pending' && ' · Pending'}
          {tx.status === 'failed' && ' · Failed'}
        </Text>
      </View>
      <Text style={[styles.amount, { color: amountColor }]}>
        {isCredit ? '+' : '-'}{formatNaira(tx.amount)}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 14,
  },
  iconWrap: {
    width: 42,
    height: 42,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  info: {
    flex: 1,
    gap: 3,
  },
  desc: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 14,
  },
  date: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
  },
  amount: {
    fontFamily: 'Outfit_600SemiBold',
    fontSize: 14,
    flexShrink: 0,
  },
});
