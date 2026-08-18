import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { formatDate, formatNaira } from '@/lib/api';
import {
  classifyTransaction,
  parseAmount,
  statusPresentation,
  txDescription,
} from '@/lib/transactionsLogic';
import type { Transaction } from '@/lib/types';

interface TransactionItemProps {
  tx: Transaction;
  /** Resolves ambiguous rows when both `type` and `direction` are missing. */
  myWalletId?: number | null;
  onPress?: () => void;
}

export function TransactionItem({ tx, myWalletId, onPress }: TransactionItemProps) {
  const colors = useColors();

  const meta = classifyTransaction(tx, myWalletId);
  const isCredit = meta.direction === 'in';
  const status = statusPresentation(tx.status);

  const iconName = (meta.icon as keyof typeof Feather.glyphMap) ?? 'activity';
  const iconBg = isCredit ? `${colors.success}18` : `${colors.destructive}18`;
  const iconColor = isCredit ? colors.success : colors.destructive;
  const amountColor = isCredit ? colors.success : colors.foreground;

  const description = txDescription(tx, myWalletId);
  const amount = parseAmount(tx.amount);

  const Container: React.ComponentType<any> = onPress ? TouchableOpacity : View;

  return (
    <Container
      style={[styles.row, { borderBottomColor: colors.border }]}
      onPress={onPress}
      {...(onPress
        ? { activeOpacity: 0.7, accessibilityRole: 'button' as const }
        : {})}
    >
      <View style={[styles.iconWrap, { backgroundColor: iconBg, borderRadius: 12 }]}>
        <Feather name={iconName} size={18} color={iconColor} />
      </View>
      <View style={styles.info}>
        <Text style={[styles.desc, { color: colors.foreground }]} numberOfLines={1}>
          {description}
        </Text>
        <Text style={[styles.date, { color: colors.mutedForeground }]}>
          {formatDate(tx.createdAt)}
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
