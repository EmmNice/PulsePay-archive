import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { Feather } from '@expo/vector-icons';
import { formatNaira } from '@/lib/api';
import type { AccountNextAction } from '@/hooks/useAccountNumber';
import type { BalanceDisplay } from '@/lib/dashboardState';
import { useBalanceVisibility } from '@/hooks/useBalanceVisibility';
import { MASKED_BALANCE } from '@/lib/balanceVisibility';
import { useColors } from '@/hooks/useColors';

interface BalanceCardProps {
  balance: string | number | BalanceDisplay;
  onRetryBalance?: () => void;
  lastUpdatedLabel?: string | null;
  accountNumber?: string;

  nextAction?: AccountNextAction;
  onResolveAccount?: () => void;
  resolvingAccount?: boolean;
  /** When the balance was last fetched (react-query dataUpdatedAt). */
  updatedAt?: number;
  onRefresh?: () => void;
  refreshing?: boolean;
  /** Cashback balance in naira; the line is hidden while unknown. */
  cashback?: number | null;
  onOpenCashback?: () => void;
}

function accountChipLabel(nextAction: AccountNextAction | undefined, busy?: boolean): string {
  if (busy) return 'Creating your account number…';
  switch (nextAction) {
    case 'COMPLETE_ONBOARDING':
      return 'Finish setting up to get your account number';
    case 'GENERATE_ACCOUNT':
      return 'Tap to get your account number';
    case 'RETRY_PROVISIONING':
      return "We couldn't create your account number — tap to retry";
    case 'VERIFY_IDENTITY':
      return 'Verify to get your account number';
    default:
      return 'Account number unavailable — tap for details';
  }
}

/** "a few seconds ago", "2 minutes ago", "an hour ago": when the balance was last fetched. */
export function describeUpdatedAt(updatedAt: number | null | undefined, now: number = Date.now()): string {
  if (!updatedAt) return 'just now';
  const s = Math.max(0, Math.round((now - updatedAt) / 1000));
  if (s < 45) return 'a few seconds ago';
  const m = Math.round(s / 60);
  if (m < 2) return 'a minute ago';
  if (m < 60) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  return h < 2 ? 'an hour ago' : `${h} hours ago`;
}

export const BalanceCard = React.memo(function BalanceCard({
  balance,
  onRetryBalance,
  lastUpdatedLabel,
  accountNumber,

  nextAction,
  onResolveAccount,
  resolvingAccount,
  updatedAt,
  onRefresh,
  refreshing,
  cashback,
  onOpenCashback,
}: BalanceCardProps) {
  const display: BalanceDisplay =
    typeof balance === 'object' && balance !== null && 'kind' in balance
      ? balance
      : { kind: 'amount', amount: Number(balance) || 0, stale: false };
  const colors = useColors();
  const { masked: hidden, preference, toggle } = useBalanceVisibility();
  const [copied, setCopied] = useState(false);
  // Re-render twice a minute so "Last updated …" keeps telling the truth.
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  const copyAccount = async () => {
    if (!accountNumber) return;
    await Clipboard.setStringAsync(accountNumber);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <View style={styles.card}>

      {/*
        Laid out like the reference: the account line on top, the balance centred and large, and the
        "last updated" note under it, straight on the screen background. No buttons under it, as on
        Kuda: Transfer is the first Quick Access tile and Add Money is on the Send screen.
      */}
      {accountNumber ? (
        <TouchableOpacity
          style={styles.acctBlock}
          onPress={copyAccount}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel={`Your PulsePay account number ${accountNumber?.split('').join(' ')}. Double tap to copy.`}
        >
          {/*
            Always PulsePay. The account is a PulsePay account as far as the customer is concerned;
            which licensed bank holds the number is our plumbing, and it only matters at the one
            point where somebody outside has to pick a bank from a list — see the Add money screen.
          */}
          <Text style={styles.acctLine} numberOfLines={1}>
            <Text style={[styles.acctBank, { color: colors.mutedForeground }]}>PulsePay · </Text>
            <Text style={[styles.acctNumber, { color: colors.foreground }]} selectable>
              {accountNumber}
            </Text>
          </Text>
          {/* Icon only: a copy glyph that turns into a tick for a moment once copied. */}
          <View style={[styles.copyPill, { backgroundColor: colors.accent }]}>
            <Feather name={copied ? 'check' : 'copy'} size={11} color={colors.accentForeground} />
          </View>
        </TouchableOpacity>
      ) : (
        <TouchableOpacity
          style={[styles.acctChip, { backgroundColor: colors.card, borderColor: colors.border }]}
          onPress={() => {
            if (onResolveAccount && (nextAction === 'GENERATE_ACCOUNT' || nextAction === 'RETRY_PROVISIONING')) {
              onResolveAccount();
              return;
            }
            router.push(nextAction === 'COMPLETE_ONBOARDING' ? '/onboarding/profile' : '/kyc');
          }}
          activeOpacity={0.7}
          disabled={resolvingAccount}
          accessibilityRole="button"
          accessibilityLabel={accountChipLabel(nextAction, resolvingAccount)}
        >
          <Feather
            name={
              nextAction === 'RETRY_PROVISIONING'
                ? 'alert-triangle'
                : nextAction === 'GENERATE_ACCOUNT'
                  ? 'plus-circle'
                  : 'shield'
            }
            size={12}
            color={colors.primary}
          />
          <Text style={[styles.acctText, { color: colors.foreground }]}>{accountChipLabel(nextAction, resolvingAccount)}</Text>
        </TouchableOpacity>
      )}

      <View style={styles.balanceRow}>
        {display.kind === 'unavailable' ? (
          <View style={styles.balanceUnavailable}>
            <Text style={[styles.balanceUnavailableText, { color: colors.foreground }]} testID="balance-unavailable">
              Balance unavailable
            </Text>
            {onRetryBalance ? (
              <TouchableOpacity
                onPress={onRetryBalance}
                accessibilityRole="button"
                accessibilityLabel="Retry loading your balance"
                hitSlop={8}
                testID="balance-retry"
              >
                <Text style={[styles.balanceRetryText, { color: colors.primary }]}>Try again</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        ) : display.kind === 'pending' ? (
          <View style={[styles.balancePending, { backgroundColor: colors.card }]} testID="balance-pending" />
        ) : (
          <Text
            style={[styles.balance, { color: colors.foreground }]}
            numberOfLines={1}
            adjustsFontSizeToFit
            accessibilityLabel={hidden ? 'Balance hidden' : formatNaira(display.amount)}
            testID="balance-amount"
          >
            {hidden ? MASKED_BALANCE : formatNaira(display.amount)}
          </Text>
        )}
        <TouchableOpacity
          onPress={toggle}
          hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}
          style={[styles.eyeToggle, { backgroundColor: colors.card, borderColor: colors.border }]}
          activeOpacity={0.6}
          accessibilityRole="button"
          accessibilityLabel={hidden ? 'Show balance' : 'Hide balance'}
          accessibilityState={{ selected: !hidden }}
          disabled={preference === null}
          testID="balance-eye-toggle"
        >
          <Feather name={hidden ? 'eye-off' : 'eye'} size={16} color={colors.foreground} />
        </TouchableOpacity>
      </View>

      {display.kind === 'amount' && display.stale && lastUpdatedLabel && !hidden ? (
        <Text style={[styles.balanceStale, { color: colors.mutedForeground }]} testID="balance-stale">
          Last updated {lastUpdatedLabel} · updating…
        </Text>
      ) : null}

      {/* Cashback sits under the balance like Kuda's overdraft line, and opens its own screen. */}
      {typeof cashback === 'number' ? (
        <TouchableOpacity
          onPress={onOpenCashback}
          style={[styles.cashbackPill, { backgroundColor: colors.card }]}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel={hidden ? 'Cashback balance hidden. Open cashback' : `Cashback balance ${formatNaira(cashback)}. Open cashback`}
          testID="balance-cashback"
        >
          <Text style={[styles.cashbackText, { color: colors.foreground }]}>
            Cashback: {hidden ? MASKED_BALANCE : formatNaira(cashback)}
          </Text>
          <Feather name="chevron-right" size={15} color={colors.foreground} />
        </TouchableOpacity>
      ) : null}

      {!(display.kind === 'amount' && display.stale && lastUpdatedLabel && !hidden) ? (
        <TouchableOpacity
          onPress={onRefresh}
          disabled={!onRefresh || refreshing}
          style={styles.updatedRow}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Refresh balance"
          testID="balance-updated"
        >
          <Text style={[styles.balanceCaption, { color: colors.mutedForeground }]}>
            {refreshing ? 'Updating…' : `Last updated ${describeUpdatedAt(updatedAt)}`}
          </Text>
          <Feather name="refresh-cw" size={12} color={colors.mutedForeground} />
        </TouchableOpacity>
      ) : null}

    </View>
  );
});

const styles = StyleSheet.create({
  // No fill of its own: the balance sits on the screen background. Colours come from the theme.
  card: { alignItems: 'center', gap: 10, paddingTop: 6 },
  eyeToggle: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  balanceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    maxWidth: '100%',
    marginTop: 2,
  },
  balance: {
    // Plus Jakarta Sans, not Outfit: Outfit has no ₦ glyph (transferRailAndGlyphs.test).
    // Same family and weight as the rest of the app, no condensed tracking: a plain, even balance.
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 34,
    letterSpacing: 0,
    flexShrink: 1,
  },
  balancePending: { height: 46, width: 170, borderRadius: 10 },
  balanceUnavailable: { height: 46, justifyContent: 'center', alignItems: 'center', gap: 2 },
  balanceUnavailableText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 19 },
  balanceRetryText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 12.5, textDecorationLine: 'underline' },
  balanceStale: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
  balanceCaption: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
  updatedRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  cashbackPill: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10 },
  cashbackText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  acctChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  acctText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  acctBlock: { flexDirection: 'row', alignItems: 'center', gap: 8, maxWidth: '100%' },
  acctLine: { flexShrink: 1 },
  acctBank: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
  acctNumber: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 14,
    letterSpacing: 0.6,
    fontVariant: ['tabular-nums'],
  },
  copyPill: {
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 20,
    borderRadius: 5,
  },
});
