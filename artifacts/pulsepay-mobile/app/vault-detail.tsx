import React, { useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { api, formatNaira, newIdempotencyKey } from '@/lib/api';
import { PinStepUp } from '@/components/PinStepUp';
import { ProcessingOverlay } from '@/components/ProcessingOverlay';
import { CurrencyInput } from '@/components/CurrencyInput';
import { Button } from '@/components/Button';
import { VaultItem } from '@/components/VaultItem';
import { toUserMessage } from '@/lib/errors';
import {
  payoutEtaLabel,
  pendingPayoutFor,
  toVault,
  toVaultPayouts,
  withPendingPayouts,
  type RawVault,
} from '@/lib/vaultLogic';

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

/** What `GET /api/vault/:id/withdraw-preview` returns. Every figure is the server's. */
interface WithdrawQuote {
  saved: number;
  penalty: number;
  payout: number;
  isEarlyBreak: boolean;
  penaltyRateLabel: string;
  lockUntil: string | null;
  holdMinutes?: number;
  settlementNote?: string;
  message: string;
}

export default function VaultDetailScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyPin } = useAuth();
  const queryClient = useQueryClient();
  const params = useLocalSearchParams<{ id: string }>();

  const [mode, setMode] = useState<Mode>('detail');
  const [step, setStep] = useState<Step>('amount');
  const [depositAmount, setDepositAmount] = useState('');
  const [pinError, setPinError] = useState('');
  const [loading, setLoading] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [notice, setNotice] = useState('');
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

  /*
   * Withdrawals in flight.
   *
   * NOT optional decoration. A withdrawal is now held for thirty minutes before it is
   * credited, and during that window the vault legitimately reads ₦0.00 with nothing in the
   * wallet to account for it. Without this query the screen shows an empty vault and a
   * missing balance and explains neither — the same "where is my money" as the stale-balance
   * bug, arrived at from the opposite direction.
   *
   * Refetched every 30s while the screen is open so the countdown moves without the customer
   * pulling to refresh, and so the banner disappears on its own when the money lands.
   */
  const payoutsQ = useQuery({
    queryKey: ['vault-payouts'],
    queryFn: async () => toVaultPayouts(await api.get<unknown>('/api/vault/payouts')),
    refetchInterval: 30_000,
  });

  const payouts = payoutsQ.data ?? [];
  const vaultId = Number(params.id);
  const pending = pendingPayoutFor(payouts, vaultId);
  // 'withdrawing' rather than 'broken' while a payout is in flight — two very different things.
  const vault = vaultQ.data
    ? withPendingPayouts([vaultQ.data], payouts)[0]
    : undefined;

  /**
   * The authoritative cost of withdrawing this vault.
   *
   * Fetched, never computed. The penalty is a figure the customer is about to agree to, and a
   * client that derives it for itself is a second definition of the fee free to disagree with
   * the one that charges. Web has worked this way since the preview endpoint existed; mobile
   * did not, which is half of why the two apps disagreed about vaults.
   */
  const quoteQ = useQuery<WithdrawQuote>({
    queryKey: ['vault', params.id, 'withdraw-preview'],
    queryFn: () => api.get<WithdrawQuote>(`/api/vault/${params.id}/withdraw-preview`),
    enabled: mode === 'withdraw' && !!params.id,
    staleTime: 0,
  });
  const quote = quoteQ.data;
  const holdMinutes = quote?.holdMinutes ?? 30;

  /** Everything a vault movement can change. Refetching one query left the rest stale. */
  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ['vault', params.id] });
    void queryClient.invalidateQueries({ queryKey: ['vaults'] });
    void queryClient.invalidateQueries({ queryKey: ['vault-payouts'] });
    void queryClient.invalidateQueries({ queryKey: ['wallet'] });
    void queryClient.invalidateQueries({ queryKey: ['transactions'] });
  };

  /** Open a flow at its first step, with nothing carried over from a previous one. */
  const startFlow = (next: 'deposit' | 'withdraw') => {
    setPinError('');
    setNotice('');
    setStep('amount');
    setDepositAmount('');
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

  // Parsed amount, and whether it is a sane value to move on with. Gating "Continue" on this is
  // what stops a ₦0.00 deposit ever reaching a PIN prompt.
  const depositValue = parseFloat(depositAmount);
  const depositValid = Number.isFinite(depositValue) && depositValue > 0;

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
      invalidateAll();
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

  /**
   * Withdraw the whole vault.
   *
   * ## The amount field that used to be here is gone
   *
   * This screen asked the customer how much to withdraw and sent `{ amount }`. The server has
   * never read it: `POST /api/vault/:id/withdraw` breaks the vault and pays out the entire
   * principal. So somebody withdrawing ₦500 from a ₦10,000 vault got all ₦10,000, their vault
   * closed, and — if it was locked — a penalty on the full ₦10,000 rather than on the ₦500 they
   * asked for. The screen was promising a product that does not exist.
   *
   * Partial withdrawal is not the fix here. The early-break penalty is defined on the whole
   * principal and `is_broken` is a per-vault flag, so slicing a vault would need a new penalty
   * model and a new notion of a partially-open vault — considerably more ways to lose money than
   * this bug had. Web already shows a full-withdrawal confirmation quoted by the server, so
   * mobile now matches it, and the customer sees the real figures before agreeing to them.
   */
  const handleWithdraw = async (pin: string) => {
    const pinCheck = await verifyPin(pin);
    if (!pinCheck.valid) {
      setPinError(pinCheck.message ?? 'Incorrect PIN');
      return;
    }
    setLoading(true);
    try {
      const res = await api.post<{ settlement?: { message?: string; minutesRemaining?: number } }>(
        `/api/vault/${params.id}/withdraw`,
        { pin },
        { idempotencyKey: idemKey ?? newIdempotencyKey() },
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      invalidateAll();
      // The server's own words about the hold. Fabricating this copy locally would be one more
      // place able to state a different number of minutes than the job that settles it.
      setNotice(
        res?.settlement?.message ??
          `Your money will reach your wallet in about ${holdMinutes} minutes. You can cancel before then.`,
      );
      setMode('detail');
      setStep('amount');
      setIdemKey(null);
    } catch (err: any) {
      setPinError(toUserMessage(err, 'generic'));
    } finally {
      setLoading(false);
    }
  };

  /**
   * Stop a withdrawal that has not settled.
   *
   * No PIN, deliberately, matching the route. Cancelling moves no money outward — it returns the
   * customer's own principal to their own vault — so the worst outcome of an unauthorised cancel
   * is a withdrawal that did not happen. Demanding a PIN would block the one person who most
   * needs this button: somebody who has just been emailed about a withdrawal they did not make,
   * by whoever also changed their PIN.
   */
  const handleCancel = async () => {
    if (!pending) return;
    setCancelling(true);
    setNotice('');
    try {
      const res = await api.post<{ message?: string }>(`/api/vault/payouts/${pending.id}/cancel`, {});
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      invalidateAll();
      setNotice(res?.message ?? `${formatNaira(pending.gross)} is back in your vault.`);
    } catch (err: any) {
      // Shown in place, not swallowed: "the window has closed" is a state the customer must be
      // told about, because the money is arriving whether they wanted it to or not.
      setNotice(toUserMessage(err, 'generic'));
      invalidateAll();
    } finally {
      setCancelling(false);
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

      {/*
        Explicit flex, a real bottom inset, and `flexGrow: 1` on the content. The header used
        `insets.top` and the bottom of the screen used nothing, so the scroll content ran flush
        into the Android navigation bar — and the actions at the end of this screen include
        breaking a locked vault. See lib/__tests__/transferLayout.test.ts.
      */}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, 12) + 16 },
          /*
            The PIN steps get the whole viewport. `PinStepUp` is a bottom-anchored sheet and pushes
            its panel down with `flexGrow`, which needs a parent that has height — a ScrollView's
            content container collapses to its children, so without this the panel would sit
            mid-screen. The page padding is dropped so the panel reaches both edges and owns its own
            bottom clearance. Same reasoning, and the same style, as `app/card-detail.tsx`.
          */
          step === 'pin' && styles.pinStepContent,
        ]}
        showsVerticalScrollIndicator={false}
      >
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

            {/*
              WHERE THE MONEY IS.

              The single most important thing on this screen while a withdrawal is in flight.
              The vault reads ₦0.00 and the wallet has not moved, and without this panel that
              is indistinguishable from money having gone missing — which is the exact
              complaint that produced the hold in the first place, only inverted.
            */}
            {pending && (
              <View
                style={[
                  styles.pendingCard,
                  { backgroundColor: `${colors.warning}14`, borderColor: `${colors.warning}55`, borderRadius: colors.radius },
                ]}
                testID="vault-pending-payout"
              >
                <View style={styles.pendingHead}>
                  <Feather name="clock" size={16} color={colors.warning} />
                  <Text style={[styles.pendingTitle, { color: colors.warning }]}>
                    {payoutEtaLabel(pending)}
                  </Text>
                </View>
                <Text style={[styles.pendingAmount, { color: colors.foreground }]}>
                  {formatNaira(pending.net)}
                </Text>
                <Text style={[styles.pendingBody, { color: colors.mutedForeground }]}>
                  {pending.penalty > 0
                    ? `${formatNaira(pending.gross)} left this vault, less a ${formatNaira(pending.penalty)} early-break penalty. We've emailed you the details.`
                    : `${formatNaira(pending.gross)} left this vault and is on its way to your wallet. We've emailed you the details.`}
                </Text>
                {pending.cancellable ? (
                  <>
                    <Button
                      title={cancelling ? 'Cancelling…' : 'Cancel withdrawal'}
                      variant="outline"
                      onPress={handleCancel}
                      disabled={cancelling}
                      testID="button-cancel-payout"
                    />
                    <Text style={[styles.pendingFine, { color: colors.mutedForeground }]}>
                      Cancelling puts the full {formatNaira(pending.gross)} straight back into this
                      vault. No penalty is charged.
                    </Text>
                  </>
                ) : (
                  <Text style={[styles.pendingFine, { color: colors.mutedForeground }]}>
                    This withdrawal can no longer be cancelled — it is being paid into your wallet
                    now.
                  </Text>
                )}
              </View>
            )}

            {notice ? (
              <Text style={[styles.notice, { color: colors.foreground, backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
                {notice}
              </Text>
            ) : null}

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

            {/*
              Actions are hidden once the vault is closed or a payout is in flight. They used to
              show regardless, so a withdrawn vault offered "Deposit" and "Withdraw" buttons that
              could only ever return "Vault not found or already withdrawn".
            */}
            {vault.status === 'broken' ? (
              <Text style={[styles.closedNote, { color: colors.mutedForeground }]}>
                This vault has been closed.
              </Text>
            ) : pending ? null : (
              <View style={styles.actionRow}>
                <Button title="Deposit" style={styles.halfBtn} onPress={() => startFlow('deposit')} />
                <Button title="Withdraw" variant="outline" style={styles.halfBtn} onPress={() => startFlow('withdraw')} />
              </View>
            )}
          </>
        )}

        {/*
          Deposit is two steps. Step one is the amount and a Continue button; the PIN
          pad only appears at step two, once there is a valid amount to authorise. The
          PIN is never shown beside an empty or unconfirmed amount.
        */}
        {mode === 'deposit' && step === 'amount' && (
          <>
            {/* The shared amount field — see components/CurrencyInput.tsx. */}
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>
                Amount to deposit (₦)
              </Text>
              <CurrencyInput
                placeholder="0.00"
                value={depositAmount}
                onChangeValue={setDepositAmount}
                autoFocus
                testID="vault-deposit-amount"
              />
            </View>
            <Button
              title="Continue"
              onPress={confirmAmount}
              disabled={!depositValid}
            />
          </>
        )}

        {mode === 'deposit' && step === 'pin' && (
          <>
            {/*
              The bottom sheet a transfer asks in, not a bare `PinPad` in the page.

              This was `<PinPad label="Enter PIN to deposit">` inside an amount card, mid-scroll —
              the fourth distinct appearance of the transaction PIN in the app, and it was
              authorising a real debit. "use the one thats on transfer for all pin on the platform"
              includes this one; a vault deposit moves money exactly as a transfer does.

              The amount card above it is gone because `PinStepUp` renders its own summary. Keeping
              both would state the figure twice on one screen.
            */}
            <PinStepUp
              summary={`Move ${formatNaira(depositValue)} from your wallet into this vault.`}
              onComplete={handleDeposit}
              /* Back to the amount, not out of the flow — `goBack` keeps what they typed. */
              onBack={goBack}
              error={pinError}
              loading={loading}
            />
            {/* Feedback while the debit is in flight, so the screen never looks frozen. */}
            <ProcessingOverlay visible={loading} summary={`Saving ${formatNaira(depositValue)} to ${vault?.name ?? 'your vault'}`} />
          </>
        )}

        {/*
          Withdrawal step one is a CONFIRMATION, not an amount form. The amount field that used
          to be here promised partial withdrawals the server does not implement — see
          handleWithdraw. Every figure below is quoted by the server.
        */}
        {mode === 'withdraw' && step === 'amount' && (
          <>
            {quoteQ.isLoading && !quote ? (
              <View style={styles.stateWrap}>
                <ActivityIndicator color={colors.primary} />
                <Text style={[styles.stateBody, { color: colors.mutedForeground }]}>
                  Working out your payout…
                </Text>
              </View>
            ) : null}

            {quoteQ.isError && !quote ? (
              <View style={[styles.warnCard, { backgroundColor: `${colors.destructive}14`, borderColor: `${colors.destructive}55`, borderRadius: colors.radius }]}>
                <Text style={[styles.warnText, { color: colors.destructive }]}>
                  We couldn't work out what this withdrawal would cost. Please try again in a
                  moment — we won't withdraw anything until we can show you the exact figure.
                </Text>
              </View>
            ) : null}

            {quote ? (
              <>
                <View style={[styles.quoteCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
                  <View style={styles.quoteRow}>
                    <Text style={[styles.quoteLabel, { color: colors.mutedForeground }]}>In this vault</Text>
                    <Text style={[styles.quoteValue, { color: colors.foreground }]}>{formatNaira(quote.saved)}</Text>
                  </View>
                  {quote.penalty > 0 ? (
                    <View style={styles.quoteRow}>
                      <Text style={[styles.quoteLabel, { color: colors.destructive }]}>
                        Early-break penalty ({quote.penaltyRateLabel})
                      </Text>
                      <Text style={[styles.quoteValue, { color: colors.destructive }]}>
                        − {formatNaira(quote.penalty)}
                      </Text>
                    </View>
                  ) : null}
                  <View style={[styles.quoteRow, styles.quoteTotal, { borderTopColor: colors.border }]}>
                    <Text style={[styles.quoteTotalLabel, { color: colors.foreground }]}>You'll receive</Text>
                    <Text style={[styles.quoteTotalValue, { color: colors.foreground }]}>{formatNaira(quote.payout)}</Text>
                  </View>
                </View>

                {/*
                  The hold, stated before they agree to it. A customer confirming a withdrawal is
                  agreeing to both the amount AND when it arrives, and the second used to be
                  "immediately" without anybody having to say so.
                */}
                <View style={[styles.warnCard, { backgroundColor: `${colors.warning}14`, borderColor: `${colors.warning}55`, borderRadius: colors.radius }]}>
                  <View style={styles.pendingHead}>
                    <Feather name="shield" size={15} color={colors.warning} />
                    <Text style={[styles.warnTitle, { color: colors.warning }]}>
                      Arrives in about {holdMinutes} minutes
                    </Text>
                  </View>
                  <Text style={[styles.warnText, { color: colors.mutedForeground }]}>
                    {quote.settlementNote ??
                      `For your security, vault withdrawals arrive about ${holdMinutes} minutes after you confirm. We'll email you straight away, and you can cancel any time before it lands.`}
                  </Text>
                </View>

                {quote.penalty > 0 && quote.lockUntil ? (
                  <Text style={[styles.inlineHint, { color: colors.mutedForeground }]}>
                    This vault is locked until {new Date(quote.lockUntil).toLocaleDateString('en-NG', { day: '2-digit', month: 'short', year: 'numeric' })}.
                    Breaking it early is what triggers the {quote.penaltyRateLabel} penalty.
                  </Text>
                ) : null}
              </>
            ) : null}

            {/*
              Confirmation is blocked until the server has quoted the cost. Letting the customer
              confirm against a placeholder would be agreeing to a charge they were never shown.
            */}
            <Button
              title={quote ? `Withdraw ${formatNaira(quote.payout)}` : 'Payout unavailable'}
              onPress={confirmAmount}
              disabled={!quote || quoteQ.isLoading}
              testID="button-vault-withdraw-continue"
            />
          </>
        )}

        {mode === 'withdraw' && step === 'pin' && (
          <>
            {/*
              Same sheet as the deposit above and as a transfer. The hold window moves into `note`
              rather than being dropped: "cancellable until then" is the one thing that makes this
              different from every other debit, and the PIN step is the last place to say it.
            */}
            <PinStepUp
              summary={`Move ${formatNaira(quote?.payout ?? 0)} from this vault to your wallet.`}
              note={`Arrives in about ${holdMinutes} minutes — cancellable until then.`}
              onComplete={handleWithdraw}
              onBack={goBack}
              error={pinError}
              loading={loading}
            />
            <ProcessingOverlay
              visible={loading}
              summary={`Withdrawing ${formatNaira(quote?.payout ?? 0)} from ${vault?.name ?? 'your vault'}`}
            />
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
  /* `paddingBottom` comes from the safe-area inset at the call site, not a constant here. */
  content: { paddingHorizontal: 20, paddingTop: 20, gap: 16, flexGrow: 1 },
  /*
   * The PIN steps, where the sheet needs the screen edges and its own bottom clearance. `flexGrow`
   * is already on `content` here, so this only has to clear the padding and the gap.
   */
  pinStepContent: { paddingHorizontal: 0, paddingTop: 0, paddingBottom: 0, gap: 0 },
  statsRow: { flexDirection: 'row', padding: 16, borderWidth: StyleSheet.hairlineWidth },
  stat: { flex: 1, alignItems: 'center', gap: 4 },
  statLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  statValue:{ fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  divider: { width: StyleSheet.hairlineWidth, height: '100%' },
  actionRow: { flexDirection: 'row', gap: 12 },
  halfBtn: { flex: 1 },
  closedNote: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, textAlign: 'center' },
  /* `FormInput`'s wrapper and label, reproduced so the field reads identically to before. */
  field: { gap: 6 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
  /*
   * `amountSummary`, `summaryLabel`, `summaryValue` and `summaryFine` were removed here.
   *
   * They styled the "Depositing / ₦5,000" card that sat above the bare `PinPad` on the two PIN
   * steps. `PinStepUp` renders its own summary, so the card would have stated the figure twice —
   * and four unused styles left behind is how the next reader concludes the old card is still
   * wanted somewhere.
   */
  inlineHint: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, lineHeight: 18, marginTop: -4 },

  // Pending payout panel — the "where is my money" answer.
  pendingCard: { padding: 16, borderWidth: StyleSheet.hairlineWidth, gap: 10 },
  pendingHead: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  pendingTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  pendingAmount:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 26 },
  pendingBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  pendingFine: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17 },
  notice: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, lineHeight: 18, padding: 14, borderWidth: StyleSheet.hairlineWidth },

  // Server-quoted withdrawal confirmation.
  quoteCard: { padding: 16, borderWidth: StyleSheet.hairlineWidth, gap: 12 },
  quoteRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  quoteLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, flex: 1 },
  quoteValue:{ fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  quoteTotal: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 12 },
  quoteTotalLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  quoteTotalValue:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  warnCard: { padding: 14, borderWidth: StyleSheet.hairlineWidth, gap: 7 },
  warnTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  warnText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
});
