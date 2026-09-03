import React, { useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { api, formatNaira, newIdempotencyKey } from '@/lib/api';
import { PinPad } from '@/components/PinPad';
import { ProcessingOverlay } from '@/components/ProcessingOverlay';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { VaultItem } from '@/components/VaultItem';
import { toUserMessage } from '@/lib/errors';
import { toVault, type RawVault } from '@/lib/vaultLogic';

type Mode = 'detail' | 'deposit' | 'withdraw';
/**
 * The PIN is a SECOND step, not a field on the amount form.
 *
 * The screen used to render the amount input and the PIN pad together, so the pad
 * sat there asking for a PIN before the customer had entered — let alone confirmed
 * — an amount. A PIN must be the thing that authorises an action the customer has
 * already decided on, which means it comes AFTER "Continue", never beside the
 * amount. `step` is what enforces that ordering.
 */
type Step = 'amount' | 'pin';

export default function VaultDetailScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyPin } = useAuth();
  const params = useLocalSearchParams<{ id: string }>();

  const [mode, setMode] = useState<Mode>('detail');
  const [step, setStep] = useState<Step>('amount');
  const [depositAmount, setDepositAmount] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [pinError, setPinError] = useState('');
  const [loading, setLoading] = useState(false);
  /*
   * One idempotency key per deposit/withdraw INTENT.
   *
   * Vault was the only money flow on this client that sent none, so it fell back to
   * the server's fingerprint dedupe — hashed from {amount, vaultId} with a 120-second
   * window. That made a second ₦1,000 deposit into the same vault look identical to a
   * retry of the first, so the server replayed the earlier response and moved no money:
   * "it goes but nothing is debited". A fresh key per intent makes each save a distinct
   * operation, while a network retry of the SAME intent still reuses the key and cannot
   * double-debit. Minted when the customer commits (Continue), matching send-internal.
   */
  const [idemKey, setIdemKey] = useState<string | null>(null);

  const vaultQ = useQuery({
    queryKey: ['vault', params.id],
    /*
     * Normalised at the boundary. The API sends the raw row — `savedAmount` /
     * `targetAmount` as strings — and this screen reads `balance` / `target`, so
     * without `toVault` every figure here rendered ₦0.00 over a real balance. See
     * lib/vaultLogic.ts.
     */
    queryFn: async () => toVault(await api.get<RawVault>(`/api/vault/${params.id}`)),
    enabled: !!params.id,
  });

  const vault = vaultQ.data;

  /** Open a flow at its first step, with nothing carried over from a previous one. */
  const startFlow = (next: 'deposit' | 'withdraw') => {
    setPinError('');
    setStep('amount');
    setDepositAmount('');
    setWithdrawAmount('');
    setIdemKey(null);
    setMode(next);
  };

  /** Commit an amount and move to the PIN step, minting the key for this intent. */
  const confirmAmount = () => {
    setPinError('');
    setIdemKey(newIdempotencyKey());
    setStep('pin');
  };

  /** The one back handler for the header, aware of which step we are on. */
  const goBack = () => {
    if (mode === 'detail') return router.back();
    if (step === 'pin') {
      // Back out of the PIN, not out of the flow — the amount is still what they typed.
      setPinError('');
      setStep('amount');
      return;
    }
    setMode('detail');
  };

  // Parsed amounts, and whether each is a sane value to move on with. Gating the
  // "Continue" button on these is what stops the ₦0.00 case in the screenshots
  // from ever reaching a PIN prompt.
  const depositValue = parseFloat(depositAmount);
  const depositValid = Number.isFinite(depositValue) && depositValue > 0;
  const withdrawValue = parseFloat(withdrawAmount);
  const withdrawValid =
    Number.isFinite(withdrawValue) && withdrawValue > 0 && (!vault || withdrawValue <= vault.balance);

  const handleDeposit = async (pin: string) => {
    const pinCheck = await verifyPin(pin);
    if (!pinCheck.valid) {
      setPinError(pinCheck.message ?? 'Incorrect PIN');
      return;
    }
    setLoading(true);
    try {
      await api.post(
        `/api/vault/${params.id}/deposit`,
        { amount: depositValue, pin },
        { idempotencyKey: idemKey ?? newIdempotencyKey() },
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await vaultQ.refetch();
      setMode('detail');
      setStep('amount');
      setDepositAmount('');
      setIdemKey(null);
    } catch (err: any) {
      setPinError(toUserMessage(err, 'generic'));
    } finally {
      setLoading(false);
    }
  };

  const handleWithdraw = async (pin: string) => {
    const pinCheck = await verifyPin(pin);
    if (!pinCheck.valid) {
      setPinError(pinCheck.message ?? 'Incorrect PIN');
      return;
    }
    setLoading(true);
    try {
      await api.post(
        `/api/vault/${params.id}/withdraw`,
        { amount: withdrawValue, pin },
        { idempotencyKey: idemKey ?? newIdempotencyKey() },
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await vaultQ.refetch();
      setMode('detail');
      setStep('amount');
      setWithdrawAmount('');
      setIdemKey(null);
    } catch (err: any) {
      setPinError(toUserMessage(err, 'generic'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={goBack} style={styles.back} accessibilityRole="button" accessibilityLabel="Go back">
          <Feather name={mode === 'detail' ? 'x' : 'arrow-left'} size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>{vault?.name ?? 'Vault'}</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {/*
          Loading and failure are RENDERED now.
          
          This screen had one guard — `{vault && mode === 'detail' && …}` — and no branch
          for pending or error. So while the query was in flight, and for ever after it
          failed, the ScrollView had zero children and the customer saw a correct header
          above an empty black screen with nothing to read and nothing to tap. It was
          failing permanently, because `GET /api/vault/:id` did not exist on the server.
          
          The missing route is fixed too, but the screen must not depend on that: a screen
          that renders nothing on error cannot tell anybody what went wrong.
        */}
        {vaultQ.isLoading && !vault ? (
          <View style={styles.stateWrap}>
            <ActivityIndicator color={colors.primary} />
          </View>
        ) : vaultQ.isError && !vault ? (
          <View style={styles.stateWrap}>
            <Feather name="alert-circle" size={26} color={colors.mutedForeground} />
            <Text style={[styles.stateTitle, { color: colors.foreground }]}>
              We could not load this vault
            </Text>
            <Text style={[styles.stateBody, { color: colors.mutedForeground }]}>
              {toUserMessage(vaultQ.error)}
            </Text>
            <TouchableOpacity
              onPress={() => void vaultQ.refetch()}
              style={[styles.retry, { borderColor: colors.primary }]}
              accessibilityRole="button"
              testID="button-vault-retry"
            >
              <Text style={[styles.retryText, { color: colors.primary }]}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {vault && mode === 'detail' && (
          <>
            <VaultItem vault={vault} />

            <View style={[styles.statsRow, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              <View style={styles.stat}>
                <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Saved</Text>
                <Text style={[styles.statValue, { color: colors.foreground }]}>{formatNaira(vault.balance)}</Text>
              </View>
              <View style={[styles.divider, { backgroundColor: colors.border }]} />
              <View style={styles.stat}>
                <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Target</Text>
                <Text style={[styles.statValue, { color: colors.foreground }]}>{formatNaira(vault.target)}</Text>
              </View>
              <View style={[styles.divider, { backgroundColor: colors.border }]} />
              <View style={styles.stat}>
                <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Remaining</Text>
                <Text style={[styles.statValue, { color: colors.primary }]}>{formatNaira(Math.max(0, vault.target - vault.balance))}</Text>
              </View>
            </View>

            <View style={styles.actionRow}>
              <Button title="Deposit" style={styles.halfBtn} onPress={() => startFlow('deposit')} />
              <Button title="Withdraw" variant="outline" style={styles.halfBtn} onPress={() => startFlow('withdraw')} />
            </View>
          </>
        )}

        {/*
          Deposit is two steps. Step one is the amount and a Continue button; the PIN
          pad only appears at step two, once there is a valid amount to authorise. The
          PIN is never shown beside an empty or unconfirmed amount.
        */}
        {mode === 'deposit' && step === 'amount' && (
          <>
            <FormInput
              label="Amount to deposit (₦)"
              placeholder="0.00"
              value={depositAmount}
              onChangeText={(t) => setDepositAmount(t.replace(/[^0-9.]/g, ''))}
              keyboardType="decimal-pad"
              autoFocus
              leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
            />
            <Button
              title="Continue"
              onPress={confirmAmount}
              disabled={!depositValid}
            />
          </>
        )}

        {mode === 'deposit' && step === 'pin' && (
          <>
            <View style={[styles.amountSummary, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              <Text style={[styles.summaryLabel, { color: colors.mutedForeground }]}>Depositing</Text>
              <Text style={[styles.summaryValue, { color: colors.foreground }]}>{formatNaira(depositValue)}</Text>
            </View>
            <PinPad label="Enter PIN to deposit" onComplete={handleDeposit} error={pinError} loading={loading} />
            {/* Feedback while the debit is in flight, so the screen never looks frozen. */}
            <ProcessingOverlay visible={loading} summary={`Saving ${formatNaira(depositValue)} to ${vault?.name ?? 'your vault'}`} />
          </>
        )}

        {mode === 'withdraw' && step === 'amount' && (
          <>
            <FormInput
              label="Amount to withdraw (₦)"
              placeholder="0.00"
              value={withdrawAmount}
              onChangeText={(t) => setWithdrawAmount(t.replace(/[^0-9.]/g, ''))}
              keyboardType="decimal-pad"
              autoFocus
              leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
            />
            {vault && withdrawAmount.length > 0 && !withdrawValid ? (
              <Text style={[styles.inlineHint, { color: colors.primary }]}>
                {withdrawValue > vault.balance
                  ? `You can withdraw up to ${formatNaira(vault.balance)}.`
                  : 'Enter an amount greater than zero.'}
              </Text>
            ) : null}
            <Button
              title="Continue"
              onPress={confirmAmount}
              disabled={!withdrawValid}
            />
          </>
        )}

        {mode === 'withdraw' && step === 'pin' && (
          <>
            <View style={[styles.amountSummary, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              <Text style={[styles.summaryLabel, { color: colors.mutedForeground }]}>Withdrawing</Text>
              <Text style={[styles.summaryValue, { color: colors.foreground }]}>{formatNaira(withdrawValue)}</Text>
            </View>
            <PinPad label="Enter PIN to withdraw" onComplete={handleWithdraw} error={pinError} loading={loading} />
            <ProcessingOverlay visible={loading} summary={`Withdrawing ${formatNaira(withdrawValue)} from ${vault?.name ?? 'your vault'}`} />
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  // Loading / error states. Centred with room to breathe, because this is the whole
  // screen when it shows — not a strip at the top of populated content.
  stateWrap: { paddingVertical: 40, alignItems: 'center', gap: 10 },
  stateTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  stateBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, textAlign: 'center', lineHeight: 18 },
  retry: { marginTop: 6, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, paddingHorizontal: 18, paddingVertical: 9 },
  retryText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },

  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 16 },
  statsRow: { flexDirection: 'row', padding: 16, borderWidth: StyleSheet.hairlineWidth },
  stat: { flex: 1, alignItems: 'center', gap: 4 },
  statLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  statValue: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  divider: { width: StyleSheet.hairlineWidth, height: '100%' },
  actionRow: { flexDirection: 'row', gap: 12 },
  halfBtn: { flex: 1 },
  amountSummary: { padding: 16, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', gap: 4 },
  summaryLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  summaryValue: { fontFamily: 'Outfit_700Bold', fontSize: 22 },
  inlineHint: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, marginTop: -4 },
});
