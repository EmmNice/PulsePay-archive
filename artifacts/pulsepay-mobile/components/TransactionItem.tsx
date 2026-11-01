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
import { recipientInitials } from '@/lib/transferLogic';
import { markForTransaction } from '@/lib/counterpartyMark';
import { CounterpartyLogo } from '@/components/CounterpartyLogo';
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
  // A small arrow on the icon says which way the money went; the icon itself stays neutral.
  const badgeColor = isCredit ? colors.credit : colors.destructive;
  // Money in is green, money out is the text colour, and anything still pending is yellow.
  const pending = status.tone === 'pending';
  const amountColor = pending ? colors.warning : isCredit ? colors.credit : colors.foreground;
  const failed = status.tone === 'destructive';

  const title = txTitle(tx, myWalletId);
  const subtitle = txSubtitle(tx, formatDate(tx.createdAt), myWalletId);
  const amount = parseAmount(tx.amount);
  // A transfer to or from a person shows their initials, the way banking apps show a contact.
  const initials = meta.category === 'transfer' && tx.counterpartyName ? recipientInitials(tx.counterpartyName) : '';
  // The bank's, biller's or PulsePay's logo, the same one the transaction screen and receipt show.
  const mark = markForTransaction(tx);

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
      {/* Rows without a logo take the theme colour, so they match the PulsePay mark in every theme. */}
      <View style={[styles.iconWrap, { backgroundColor: mark ? colors.secondary : `${colors.primaryFill}26` }]}>
        {mark ? (
          <CounterpartyLogo spec={mark} size={42} />
        ) : initials ? (
          <Text style={[styles.initials, { color: colors.primaryFill }]}>{initials}</Text>
        ) : (
          <Feather name={iconName} size={18} color={colors.primaryFill} />
        )}
        <View style={[styles.badge, { backgroundColor: badgeColor, borderColor: colors.background }]}>
          <Feather name={isCredit ? 'arrow-down-left' : 'arrow-up-right'} size={9} color={colors.background} />
        </View>
      </View>
      <View style={styles.info}>
        <Text style={[styles.desc, { color: colors.foreground }]} numberOfLines={1}>
          {title}
        </Text>
        <Text style={[styles.date, { color: colors.mutedForeground }]} numberOfLines={1}>
          {subtitle}
        </Text>
      </View>
      <View style={styles.end}>
        <Text style={[styles.amount, { color: amountColor }, failed && styles.struck]}>
          {isCredit ? '+' : '\u2212'}
          {formatNaira(amount)}
        </Text>
        {status.tone === 'pending' || failed ? (
          <Text style={[styles.status, { color: failed ? colors.destructive : colors.warning }]}>
            {failed ? status.label : 'Pending'}
          </Text>
        ) : null}
      </View>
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
    prev.tx.counterpartyBankLogoUrl === next.tx.counterpartyBankLogoUrl &&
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
  initials: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 14,
  },
  badge: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  end: {
    alignItems: 'flex-end',
    gap: 3,
    flexShrink: 0,
  },
  amount: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 14.5,
  },
  struck: { textDecorationLine: 'line-through' },
  status: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11.5,
  },
});
