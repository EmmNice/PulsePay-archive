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

/**
 * One ledger row.
 *
 * Wrapped in `React.memo` at the bottom of this file. It is rendered inside the
 * `FlatList` on the transactions screen AND mapped on the home screen, and both of those
 * hold state that changes for reasons unrelated to any individual row — the search box,
 * the month selector, a pull-to-refresh. Without memoisation every keystroke in the search
 * field re-rendered every visible row, including re-deriving the icon, the formatted date
 * and the signed amount for each.
 *
 * `React.memo` was used nowhere in either codebase; this is the clearest candidate in it,
 * because the props are a stable object reference from the query cache plus two scalars.
 */
function TransactionItemComponent({ tx, myWalletId, onPress }: TransactionItemProps) {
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

/**
 * Re-render only when this row's own data changes.
 *
 * The comparator is explicit rather than relying on the default shallow check, because
 * `onPress` is frequently an inline arrow at the call site — a new function identity on
 * every parent render, which would defeat `memo` entirely and make it look like it was
 * working while doing nothing. What actually determines the rendered output is the
 * transaction's identity and the fields displayed, plus which wallet is "mine" (that
 * decides the sign and the icon direction).
 *
 * `updatedAt` is deliberately not compared — the model has no such column. `status` and
 * `amount` are, because a pending row settling is the one in-place change that must
 * repaint.
 */
export const TransactionItem = React.memo(
  TransactionItemComponent,
  (prev, next) =>
    prev.tx.id === next.tx.id &&
    prev.tx.status === next.tx.status &&
    prev.tx.amount === next.tx.amount &&
    prev.tx.note === next.tx.note &&
    prev.myWalletId === next.myWalletId,
);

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
