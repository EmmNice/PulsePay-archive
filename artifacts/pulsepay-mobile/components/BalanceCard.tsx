import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { router } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { Feather } from '@expo/vector-icons';
import { formatNaira } from '@/lib/api';
import type { AccountNextAction } from '@/hooks/useAccountNumber';
import type { BalanceDisplay } from '@/lib/dashboardState';
import { useBalanceVisibility } from '@/hooks/useBalanceVisibility';
import { MASKED_BALANCE } from '@/lib/balanceVisibility';

interface BalanceCardProps {
  balance: string | number | BalanceDisplay;
  onRetryBalance?: () => void;
  lastUpdatedLabel?: string | null;
  accountNumber?: string;

  nextAction?: AccountNextAction;
  onResolveAccount?: () => void;
  resolvingAccount?: boolean;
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

export const BalanceCard = React.memo(function BalanceCard({
  balance,
  onRetryBalance,
  lastUpdatedLabel,
  accountNumber,

  nextAction,
  onResolveAccount,
  resolvingAccount,
}: BalanceCardProps) {
  const display: BalanceDisplay =
    typeof balance === 'object' && balance !== null && 'kind' in balance
      ? balance
      : { kind: 'amount', amount: Number(balance) || 0, stale: false };
  const { masked: hidden, preference, toggle } = useBalanceVisibility();
  const [copied, setCopied] = useState(false);

  const copyAccount = async () => {
    if (!accountNumber) return;
    await Clipboard.setStringAsync(accountNumber);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <LinearGradient
      colors={['#D86552', '#C34430', '#9F3724']}
      start={{ x: 0, y: 0 }}
      end={{ x: 1, y: 1 }}
      style={styles.card}
    >
      {}
      <View style={styles.circle1} pointerEvents="none" />
      <View style={styles.circle2} pointerEvents="none" />

      {/*
        Laid out like the reference: the account line on top, the balance centred and large, and the
        "last updated" note under it. The coral ground stays — it is PulsePay's colour.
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
            <Text style={styles.acctBank}>PulsePay · </Text>
            <Text style={styles.acctNumber} selectable>
              {accountNumber}
            </Text>
          </Text>
          <View style={[styles.copyPill, copied && styles.copyPillDone]}>
            <Feather
              name={copied ? 'check' : 'copy'}
              size={12}
              color={copied ? '#0E3F26' : '#FFFFFF'}
            />
            <Text style={[styles.copyPillText, copied && { color: '#0E3F26' }]}>
              {copied ? 'Copied' : 'Copy'}
            </Text>
          </View>
        </TouchableOpacity>
      ) : (
        <TouchableOpacity
          style={styles.acctChip}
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
            color="rgba(255,255,255,0.7)"
          />
          <Text style={styles.acctText}>{accountChipLabel(nextAction, resolvingAccount)}</Text>
        </TouchableOpacity>
      )}

      <View style={styles.balanceRow}>
        {display.kind === 'unavailable' ? (
          <View style={styles.balanceUnavailable}>
            <Text style={styles.balanceUnavailableText} testID="balance-unavailable">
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
                <Text style={styles.balanceRetryText}>Try again</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        ) : display.kind === 'pending' ? (
          <View style={styles.balancePending} testID="balance-pending" />
        ) : (
          <Text
            style={styles.balance}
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
          style={styles.eyeToggle}
          activeOpacity={0.6}
          accessibilityRole="button"
          accessibilityLabel={hidden ? 'Show balance' : 'Hide balance'}
          accessibilityState={{ selected: !hidden }}
          disabled={preference === null}
          testID="balance-eye-toggle"
        >
          <Feather name={hidden ? 'eye-off' : 'eye'} size={16} color="#FFFFFF" />
        </TouchableOpacity>
      </View>

      {display.kind === 'amount' && display.stale && lastUpdatedLabel && !hidden ? (
        <Text style={styles.balanceStale} testID="balance-stale">
          Last updated {lastUpdatedLabel} · updating…
        </Text>
      ) : (
        <Text style={styles.balanceCaption}>Available balance</Text>
      )}

      {}
      <View style={styles.actions}>
        <TouchableOpacity
          style={[styles.actionBtn, styles.actionSecondary]}
          onPress={() => router.push('/add-money')}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel="Add money"
        >
          <Feather name="plus-circle" size={16} color="#FFFFFF" />
          <Text style={styles.actionText}>Add Money</Text>
        </TouchableOpacity>
        {}
        <TouchableOpacity
          style={[styles.actionBtn, styles.actionPrimary]}
          onPress={() => router.push('/(tabs)/transfer')}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel="Send money"
        >
          {}
          <Feather name="arrow-up-right" size={16} color="#8A2E1C" />
          <Text style={[styles.actionText, styles.actionTextPrimary]}>Send Money</Text>
        </TouchableOpacity>
      </View>
    </LinearGradient>
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: 20,
    paddingHorizontal: 18,
    paddingTop: 18,
    paddingBottom: 18,
    overflow: 'hidden',
    position: 'relative',
    alignItems: 'center',
    gap: 10,
  },
  eyeToggle: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
    backgroundColor: 'rgba(255,255,255,0.18)',
  },
  balanceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    maxWidth: '100%',
    marginTop: 4,
  },
  balance: {
    // Plus Jakarta Sans, not Outfit: Outfit has no ₦ glyph (transferRailAndGlyphs.test).
    fontFamily: 'PlusJakartaSans_800ExtraBold',
    fontSize: 38,
    color: '#FFFFFF',
    letterSpacing: -0.6,
    flexShrink: 1,
  },
  balancePending: {
    height: 46,
    width: 170,
    borderRadius: 10,
    backgroundColor: 'rgba(255,255,255,0.18)',
  },
  balanceUnavailable: { height: 46, justifyContent: 'center', alignItems: 'center', gap: 2 },
  balanceUnavailableText: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 19,
    color: 'rgba(255,255,255,0.92)',
  },
  balanceRetryText: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 12.5,
    color: '#FFFFFF',
    textDecorationLine: 'underline',
  },
  balanceStale: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12,
    color: 'rgba(255,255,255,0.72)',
  },
  balanceCaption: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12,
    color: 'rgba(255,255,255,0.72)',
  },
  acctChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.14)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.22)',
  },
  acctText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, color: 'rgba(255,255,255,0.92)' },
  acctBlock: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingLeft: 14,
    paddingRight: 5,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.14)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.22)',
    maxWidth: '100%',
  },
  acctLine: { flexShrink: 1 },
  acctBank: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13,
    color: 'rgba(255,255,255,0.8)',
  },
  acctNumber: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 13.5,
    color: '#FFFFFF',
    letterSpacing: 0.8,
    fontVariant: ['tabular-nums'],
  },
  copyPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    height: 28,
    borderRadius: 14,
    backgroundColor: 'rgba(255,255,255,0.26)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.34)',
  },
  copyPillDone: { backgroundColor: '#8FE3B0', borderColor: '#8FE3B0' },
  copyPillText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 12, color: '#FFFFFF' },
  actions: { flexDirection: 'row', gap: 12, alignSelf: 'stretch', marginTop: 6 },
  actionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 48,
    paddingHorizontal: 10,
    borderRadius: 999,
  },
  actionSecondary: {
    backgroundColor: 'rgba(255,255,255,0.22)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.4)',
  },
  actionPrimary: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#FFFFFF',
  },
  actionText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14.5, color: '#FFFFFF' },
  actionTextPrimary: { color: '#8A2E1C', fontFamily: 'PlusJakartaSans_700Bold' },
  circle1: {
    position: 'absolute',
    width: 140,
    height: 140,
    borderRadius: 70,
    backgroundColor: 'rgba(255,255,255,0.06)',
    right: -30,
    top: -40,
  },
  circle2: {
    position: 'absolute',
    width: 100,
    height: 100,
    borderRadius: 50,
    backgroundColor: 'rgba(255,255,255,0.05)',
    left: -20,
    bottom: -30,
  },
});
