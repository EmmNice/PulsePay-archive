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

      <View style={styles.top}>
        <View>
          <Text style={styles.label}>TOTAL BALANCE</Text>
          <Text style={styles.sublabel}>NGN Wallet</Text>
        </View>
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
          <Feather name={hidden ? 'eye-off' : 'eye'} size={18} color="#FFFFFF" />
        </TouchableOpacity>
      </View>

      {}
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
        <>
          <Text
            style={styles.balance}
            accessibilityLabel={hidden ? 'Balance hidden' : formatNaira(display.amount)}
            testID="balance-amount"
          >
            {hidden ? MASKED_BALANCE : formatNaira(display.amount)}
          </Text>
          {}
          {display.stale && lastUpdatedLabel && !hidden ? (
            <Text style={styles.balanceStale} testID="balance-stale">
              Last updated {lastUpdatedLabel} · updating…
            </Text>
          ) : null}
        </>
      )}

      {}
      {accountNumber ? (
        <TouchableOpacity
          style={styles.acctBlock}
          onPress={copyAccount}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel={`Your PulsePay account number ${accountNumber?.split('').join(' ')}. Double tap to copy.`}
        >
          <View style={{ flex: 1 }}>
            {/*
              Always PulsePay. The account is a PulsePay account as far as the customer is concerned;
              which licensed bank holds the number is our plumbing, and it only matters at the one
              point where somebody outside has to pick a bank from a list — see the Add money screen.
            */}
            <Text style={styles.acctBank} numberOfLines={1}>
              PulsePay
            </Text>
            <Text style={styles.acctNumber} selectable>
              {accountNumber}
            </Text>
          </View>
          <View style={[styles.copyPill, copied && styles.copyPillDone]}>
            <Feather
              name={copied ? 'check' : 'copy'}
              size={13}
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
    padding: 22,
    overflow: 'hidden',
    position: 'relative',
    gap: 14,
  },
  top: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  label: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 11,
    letterSpacing: 1.2,
    color: 'rgba(255,255,255,0.9)',
  },
  sublabel: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    color: 'rgba(255,255,255,0.65)',
    marginTop: 2,
  },
  eyeToggle: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
    backgroundColor: 'rgba(255,255,255,0.18)',
  },
  balance:{
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 36,
    color: '#FFFFFF',
    letterSpacing: -0.5,
  },
  balancePending: {
    height: 43,
    width: '55%',
    borderRadius: 10,
    backgroundColor: 'rgba(255,255,255,0.18)',
  },
  balanceUnavailable: { height: 43, justifyContent: 'center', gap: 2 },
  balanceUnavailableText:{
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
    fontSize: 11.5,
    color: 'rgba(255,255,255,0.72)',
    marginTop: 2,
  },
  acctChip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: 'rgba(255,255,255,0.14)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.22)',
  },
  acctText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, color: 'rgba(255,255,255,0.92)' },
  acctBlock: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: 'rgba(255,255,255,0.14)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.22)',
  },
  acctBank: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11.5,
    color: 'rgba(255,255,255,0.72)',
    letterSpacing: 0.2,
  },
  acctNumber: {
    fontFamily: 'Outfit_700Bold',
    fontSize: 17,
    color: '#FFFFFF',
    letterSpacing: 1.6,
    marginTop: 1,
    fontVariant: ['tabular-nums'],
  },
  copyPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.26)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.34)',
  },
  copyPillDone: { backgroundColor: '#8FE3B0', borderColor: '#8FE3B0' },
  copyPillText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 12, color: '#FFFFFF' },
  actions: { flexDirection: 'row', gap: 12 },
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
    right: 40,
    bottom: -20,
  },
});
