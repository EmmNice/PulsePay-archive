import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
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
import { AppDialog, type DialogAction, type DialogTone } from '@/components/AppDialog';
import { VaultItem } from '@/components/VaultItem';
import { VaultAutoFundForm } from '@/components/VaultAutoFundForm';
import { toUserMessage } from '@/lib/errors';
import { formatReadableDate } from '@/lib/displayFormatters';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import {
  cadenceSentence,
  checkDraft,
  draftFromSchedule,
  draftToBody,
  emptyDraft,
  occurrenceSentence,
  occurrenceTone,
  scheduleSentence,
  stoppedCadenceSentence,
  stoppedReasonSentence,
  toAutoFundOccurrences,
  toAutoFundSchedule,
  toStoppedAutoFund,
  type AutoFundDraft,
  type RawAutoFundSchedule,
  type RawStoppedAutoFund,
} from '@/lib/autoFundLogic';
import {
  payoutEtaLabel,
  pendingPayoutFor,
  toVault,
  toVaultPayouts,
  withPendingPayouts,
  type RawVault,
  canStartAutoFund,
  FLEXIBLE_AUTOFUND_COPY,
  lockTermsLine,
} from '@/lib/vaultLogic';

type Mode = 'detail' | 'deposit' | 'withdraw' | 'auto-fund';
type Step = 'amount' | 'pin';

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

function VaultDetailScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { width, fontScale } = useWindowDimensions();
  const stackAutoFundActions = width < 380 || fontScale >= 1.2;
  const { verifyPin } = useAuth();
  const queryClient = useQueryClient();
  /**
   * `mode` is set by the link Fin offers. See the effect below `startAutoFund`.
   *
   * Only `auto-fund` is acted on — an unrecognised value leaves the screen on its normal detail view
   * rather than trying to interpret it.
   */
  const params = useLocalSearchParams<{ id: string; mode?: string }>();

  const [mode, setMode] = useState<Mode>('detail');
  const [step, setStep] = useState<Step>('amount');
  const [depositAmount, setDepositAmount] = useState('');
  const [pinError, setPinError] = useState('');
  const [loading, setLoading] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [notice, setNotice] = useState('');
  const [idemKey, setIdemKey] = useState<string | null>(null);

  const [draft, setDraft] = useState<AutoFundDraft>(emptyDraft);
  const [draftError, setDraftError] = useState('');
  const [autoFundBusy, setAutoFundBusy] = useState(false);
  const [dialog, setDialog] = useState<{
    tone?: DialogTone;
    title: string;
    message?: string;
    actions?: DialogAction[];
  } | null>(null);
  const [closing, setClosing] = useState(false);

  const vaultQ = useQuery({
    queryKey: ['vault', params.id],
    queryFn: async () => toVault(await api.get<RawVault>(`/api/vault/${params.id}`)),
    enabled: !!params.id,
  });

  const payoutsQ = useQuery({
    queryKey: ['vault-payouts'],
    queryFn: async () => toVaultPayouts(await api.get<unknown>('/api/vault/payouts')),
    refetchInterval: 30_000,
  });

  const payouts = payoutsQ.data ?? [];
  const vaultId = Number(params.id);
  const pending = pendingPayoutFor(payouts, vaultId);
  const vault = vaultQ.data
    ? withPendingPayouts([vaultQ.data], payouts)[0]
    : undefined;
  /*
   * Emptied: withdrawn (money on its way, or already in the wallet). `withPendingPayouts` relabels a
   * withdrawn vault as 'withdrawing', so this reads the server's own state, not the relabelled one —
   * otherwise a withdrawn vault was offered "Set up automatic funding" and a red "Remaining" figure.
   */
  const emptied = vaultQ.data?.status === 'broken' || !!pending;
  /** Locked vaults only. A Flexible vault keeps a schedule it already had, but cannot start one. */
  const autoFundAllowed = canStartAutoFund(vaultQ.data);

  const quoteQ = useQuery<WithdrawQuote>({
    queryKey: ['vault', params.id, 'withdraw-preview'],
    queryFn: () => api.get<WithdrawQuote>(`/api/vault/${params.id}/withdraw-preview`),
    enabled: mode === 'withdraw' && !!params.id,
    staleTime: 0,
  });
  const quote = quoteQ.data;
  const holdMinutes = quote?.holdMinutes ?? 30;

  const autoFundQ = useQuery({
    queryKey: ['vault', params.id, 'auto-fund'],
    queryFn: async () => {
      const res = await api.get<{
        schedule: RawAutoFundSchedule | null;
        stoppedSchedule: RawStoppedAutoFund | null;
        occurrences: unknown;
      }>(`/api/vault/${params.id}/auto-fund`);
      return {
        schedule: toAutoFundSchedule(res?.schedule ?? null),
        stoppedSchedule: toStoppedAutoFund(res?.stoppedSchedule ?? null),
        occurrences: toAutoFundOccurrences(res?.occurrences),
      };
    },
    enabled: !!params.id,
  });
  const schedule = autoFundQ.data?.schedule ?? null;
  const stoppedSchedule = autoFundQ.data?.stoppedSchedule ?? null;
  const occurrences = autoFundQ.data?.occurrences ?? [];

  const limitsQ = useQuery({
    queryKey: ['vault-auto-fund-limits'],
    queryFn: () => api.get<{ maxMonthlyDay: number }>('/api/vault/auto-fund/limits'),
    staleTime: Infinity,
  });
  const maxMonthlyDay = limitsQ.data?.maxMonthlyDay ?? 31;

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ['vault', params.id] });
    void queryClient.invalidateQueries({ queryKey: ['vaults'] });
    void queryClient.invalidateQueries({ queryKey: ['vault-payouts'] });
    void queryClient.invalidateQueries({ queryKey: ['wallet'] });
    void queryClient.invalidateQueries({ queryKey: ['transactions'] });
    void queryClient.invalidateQueries({ queryKey: ['vault', params.id, 'auto-fund'] });
  };

  const startFlow = (next: 'deposit' | 'withdraw') => {
    setPinError('');
    setNotice('');
    setStep('amount');
    setDepositAmount('');
    setIdemKey(null);
    setMode(next);
  };

  const closeVault = () => {
    setDialog({
      tone: 'warning',
      title: 'Close this vault?',
      message:
        `${vault?.name ?? 'This vault'} is empty, so nothing will be moved. ` +
        'It will be removed from your vaults and this cannot be undone.',
      actions: [
        { label: 'Keep it', quiet: true },
        {
          label: 'Close vault',
          onPress: async () => {
            if (closing) return;
            setClosing(true);
            try {
              await api.post(`/api/vault/${params.id}/close`, {});
              invalidateAll();
              router.back();
            } catch (e) {
              setDialog({
                tone: 'error',
                title: 'Could not close this vault',
                message: toUserMessage(e, 'transfer'),
              });
            } finally {
              setClosing(false);
            }
          },
        },
      ],
    });
  };

  const confirmAmount = () => {
    setPinError('');
    setIdemKey(newIdempotencyKey());
    setStep('pin');
  };

  const startAutoFund = () => {
    setPinError('');
    setNotice('');
    setDraftError('');
    setDraft(schedule ? draftFromSchedule(schedule) : emptyDraft());
    setIdemKey(null);
    setStep('amount');
    setMode('auto-fund');
  };

  /*
   * Open the Auto Fund step directly when the customer was sent here for it.
   *
   * Fin can open a Vault with a target but cannot set up the money going in automatically — that is a
   * standing instruction to take money and it needs the transaction PIN, so it happens on this screen.
   * The link Fin offers carries `mode=auto-fund`, so the customer arrives at the step they were
   * promised rather than on the detail view hunting for the right card.
   *
   * Waits for the schedule read to settle, because `startAutoFund` seeds the form from an existing
   * schedule: firing early would show an empty form to somebody who already saves automatically, and
   * they would reasonably think theirs had been lost.
   *
   * Once only. Re-running it would yank the customer back to this step every time the screen
   * re-rendered, including after they deliberately backed out of it.
   */
  const wantsAutoFundStep = params.mode === 'auto-fund';
  const autoFundStepOpened = useRef(false);

  useEffect(() => {
    if (!wantsAutoFundStep || autoFundStepOpened.current) return;
    if (!autoFundQ.isSuccess || !vaultQ.isSuccess) return;
    autoFundStepOpened.current = true;
    // A Flexible vault with no schedule cannot start one, so it stays on the detail view, where the
    // Automatic funding card says why, instead of opening a form the server would refuse.
    if (!schedule && !autoFundAllowed) return;
    startAutoFund();
    // `startAutoFund` is stable for this purpose and re-running on its identity would defeat the
    // once-only guard above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsAutoFundStep, autoFundQ.isSuccess, vaultQ.isSuccess]);

  const confirmAutoFund = () => {
    const check = checkDraft(draft, maxMonthlyDay);
    if (!check.ok) {
      setDraftError(check.message);
      return;
    }
    setDraftError('');
    setPinError('');
    setIdemKey(newIdempotencyKey());
    setStep('pin');
  };

  const handleAutoFundSave = async (pin: string) => {
    const check = checkDraft(draft, maxMonthlyDay);
    if (!check.ok) {
      setPinError(check.message);
      return;
    }
    const pinCheck = await verifyPin(pin);
    if (!pinCheck.valid) {
      setPinError(pinCheck.message ?? 'Incorrect PIN');
      return;
    }
    setLoading(true);
    try {
      const body = { ...draftToBody(draft, check.amount), pin };
      if (schedule) {
        await api.patch(`/api/vault/auto-fund/${schedule.id}`, body);
      } else {
        await api.post(`/api/vault/${params.id}/auto-fund`, body, {
          idempotencyKey: idemKey ?? newIdempotencyKey(),
        });
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      invalidateAll();
      setNotice(
        schedule
          ? 'Your automatic funding has been updated.'
          : 'Automatic funding is on. Nothing moves until the first date.',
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

  const handleAutoFundAction = async (action: 'pause' | 'resume' | 'cancel') => {
    if (!schedule || autoFundBusy) return;
    setAutoFundBusy(true);
    setNotice('');
    try {
      await api.post(`/api/vault/auto-fund/${schedule.id}/${action}`, {});
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      invalidateAll();
      setNotice(
        action === 'pause'
          ? 'Paused. Nothing will move until you turn it back on.'
          : action === 'resume'
            ? 'Back on. The next funding date is shown above.'
            : 'Automatic funding is off. Past funding stays in your vault.',
      );
    } catch (err: any) {
      setNotice(toUserMessage(err, 'generic'));
      invalidateAll();
    } finally {
      setAutoFundBusy(false);
    }
  };

  const confirmStopAutoFund = () => {
    if (!schedule || autoFundBusy) return;
    setDialog({
      tone: 'warning',
      title: 'Stop automatic funding?',
      message:
        'This vault will stop funding itself. Money already saved stays where it is, but the ' +
        'schedule cannot be restarted — you would need to set a new one up.',
      actions: [
        { label: 'Keep saving', quiet: true },
        { label: 'Stop it', onPress: () => void handleAutoFundAction('cancel') },
      ],
    });
  };

  const goBack = () => {
    if (mode === 'detail') return router.back();
    if (step === 'pin') {
      setPinError('');
      setStep('amount');
      return;
    }
    setMode('detail');
  };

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

      {}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, 12) + 16 },
          step === 'pin' && styles.pinStepContent,
        ]}
        showsVerticalScrollIndicator={false}
      >
        {}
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

            {}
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
                    ? `On its way to your wallet — ${formatNaira(pending.gross)} less a ${formatNaira(pending.penalty)} early-break penalty.`
                    : 'On its way to your wallet.'}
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
                      Changed your mind? Cancel and the full {formatNaira(pending.gross)} goes back
                      into this vault, with no penalty.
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

            {/*
              Stacked rows, not three columns.

              Three columns gave each amount about a third of the card — roughly 90dp on a normal
              phone — and "₦500,000.00" does not fit in that at a legible size. It wrapped mid-number
              into "₦500,000.0" and a lone "0" on the next line, which is not a slightly-off layout:
              a figure broken across lines can be misread, and this screen is where somebody decides
              whether to withdraw.

              Narrowing the font was not a fix either. It buys a few characters and then fails again
              at ₦1,000,000.00, and every Naira balance grows. `adjustsFontSizeToFit` — which the
              transactions summary leans on for the same problem — is iOS-only in React Native, so on
              Android it does nothing and `numberOfLines={1}` alone would truncate the amount, which
              is worse than wrapping it.

              A row per figure gives each one the full width of the card. It cannot wrap, it cannot
              truncate, it holds any amount the product can produce, and it still works when the
              customer has OS font scaling turned up.
            */}
            {/*
              The lock terms, always visible. Without this a customer could not tell a flexible
              vault (no penalty, by design) from a locked one, and read "no 2.5% taken" as a bug.
            */}
            {!emptied ? (
              <View style={styles.lockTerms} testID="vault-lock-terms">
                <Feather
                  name={lockTermsLine(vault).tone === 'locked' ? 'lock' : 'unlock'}
                  size={14}
                  color={lockTermsLine(vault).tone === 'locked' ? colors.warning : colors.mutedForeground}
                />
                <Text style={[styles.lockTermsText, { color: colors.mutedForeground }]}>{lockTermsLine(vault).text}</Text>
              </View>
            ) : null}

            {/* Not on an emptied vault: "₦0 saved, ₦20,000 remaining" in red says nothing true about it. */}
            {!emptied ? (
            <View style={[styles.statsCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              {[
                { label: 'Saved', value: formatNaira(vault.balance), tint: colors.foreground },
                { label: 'Target', value: formatNaira(vault.target), tint: colors.foreground },
                {
                  label: 'Remaining',
                  value: formatNaira(Math.max(0, vault.target - vault.balance)),
                  tint: colors.primary,
                },
              ].map((row, index) => (
                <View
                  key={row.label}
                  style={[
                    styles.statRow,
                    index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border } : null,
                  ]}
                >
                  <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>{row.label}</Text>
                  {/*
                    `numberOfLines={1}` is safe here only because the value has the width to fit.
                    `adjustsFontSizeToFit` is the iOS-only backstop for an absurd amount; on Android
                    the width is what does the work.
                  */}
                  <Text
                    style={[styles.statValue, { color: row.tint }]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                  >
                    {row.value}
                  </Text>
                </View>
              ))}
            </View>
            ) : null}

            {}
            {vault.status === 'broken' ? (
              <Text style={[styles.closedNote, { color: colors.mutedForeground }]}>
                This vault has been closed.
              </Text>
            ) : pending ? null : vault.balance <= 0 ? (
              <>
                <View style={styles.actionRow}>
                  <Button title="Deposit" style={styles.fullBtn} onPress={() => startFlow('deposit')} />
                </View>
                <TouchableOpacity
                  onPress={closeVault}
                  disabled={closing}
                  style={styles.closeVaultBtn}
                  testID="button-vault-close"
                >
                  <Feather name="trash-2" size={14} color={colors.mutedForeground} />
                  <Text style={[styles.closeVaultText, { color: colors.mutedForeground }]}>
                    {closing ? 'Closing…' : 'Close this vault'}
                  </Text>
                </TouchableOpacity>
              </>
            ) : (
              <View style={styles.actionRow}>
                <Button title="Deposit" style={styles.halfBtn} onPress={() => startFlow('deposit')} />
                <Button title="Withdraw" variant="outline" style={styles.halfBtn} onPress={() => startFlow('withdraw')} />
              </View>
            )}

            {}
            {emptied ? (
              <EmptiedVaultFunding
                pending={!!pending}
                stoppedAt={stoppedSchedule?.stoppedAt ?? null}
                hadSchedule={!!(schedule || stoppedSchedule)}
                occurrences={occurrences}
              />
            ) : (
              <View
                style={[
                  styles.autoFundCard,
                  { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius },
                ]}
                testID="vault-auto-fund"
              >
                <View style={styles.autoFundHead}>
                  <Feather name="repeat" size={16} color={colors.primary} />
                  <Text style={[styles.autoFundTitle, { color: colors.foreground }]}>
                    Automatic funding
                  </Text>
                  {schedule?.status === 'paused' ? (
                    <View style={[styles.pill, { backgroundColor: `${colors.warning}22` }]}>
                      <Text style={[styles.pillText, { color: colors.warning }]}>Paused</Text>
                    </View>
                  ) : schedule?.status === 'active' ? (
                    <View style={[styles.pill, { backgroundColor: `${colors.primary}18` }]}>
                      <Text style={[styles.pillText, { color: colors.primary }]}>On</Text>
                    </View>
                  ) : stoppedSchedule ? (
                    <View style={[styles.pill, { backgroundColor: `${colors.mutedForeground}1F` }]}>
                      <Text style={[styles.pillText, { color: colors.mutedForeground }]}>Stopped</Text>
                    </View>
                  ) : null}
                </View>

                {autoFundQ.isLoading && !autoFundQ.data ? (
                  <ActivityIndicator color={colors.primary} />
                ) : schedule ? (
                  <>
                    <Text style={[styles.autoFundLine, { color: colors.foreground }]}>
                      {scheduleSentence(schedule, formatNaira)}
                    </Text>
                    {}
                    {schedule.status === 'active' && schedule.nextRunAt ? (
                      <Text style={[styles.autoFundNext, { color: colors.mutedForeground }]}>
                        Next on {formatReadableDate(schedule.nextRunAt)}
                      </Text>
                    ) : null}
                    <View
                      style={[
                        styles.autoFundActions,
                        stackAutoFundActions && styles.autoFundActionsStacked,
                      ]}
                    >
                      {schedule.status === 'active' ? (
                        <Button
                          title="Pause"
                          variant="outline"
                          size="sm"
                          adaptiveHeight
                          style={[styles.thirdBtn, stackAutoFundActions && styles.stackedBtn]}
                          disabled={autoFundBusy}
                          onPress={() => void handleAutoFundAction('pause')}
                          testID="button-autofund-pause"
                        />
                      ) : (
                        <Button
                          title="Turn on"
                          size="sm"
                          adaptiveHeight
                          style={[styles.thirdBtn, stackAutoFundActions && styles.stackedBtn]}
                          disabled={autoFundBusy}
                          onPress={() => void handleAutoFundAction('resume')}
                          testID="button-autofund-resume"
                        />
                      )}
                      <Button
                        title="Edit"
                        variant="outline"
                        size="sm"
                        adaptiveHeight
                        style={[styles.thirdBtn, stackAutoFundActions && styles.stackedBtn]}
                        onPress={startAutoFund}
                        testID="button-autofund-edit"
                      />
                      {}
                      <Button
                        title="Cancel"
                        variant="ghost"
                        size="sm"
                        adaptiveHeight
                        style={[styles.thirdBtn, stackAutoFundActions && styles.stackedBtn]}
                        disabled={autoFundBusy}
                        onPress={confirmStopAutoFund}
                        testID="button-autofund-cancel"
                      />
                    </View>
                  </>
                ) : stoppedSchedule ? (
                  <>
                    <Text style={[styles.autoFundLine, { color: colors.foreground }]}>
                      {stoppedCadenceSentence(stoppedSchedule, formatNaira)}
                    </Text>
                    <Text
                      style={[styles.autoFundStopped, { color: colors.mutedForeground }]}
                      testID="autofund-stopped-reason"
                    >
                      {stoppedReasonSentence(stoppedSchedule)}
                      {stoppedSchedule.stoppedAt
                        ? ` Stopped on ${formatReadableDate(stoppedSchedule.stoppedAt)}.`
                        : ''}
                    </Text>
                    {autoFundAllowed ? (
                      <Button
                        title="Set up automatic funding"
                        variant="outline"
                        onPress={startAutoFund}
                        testID="button-autofund-start"
                      />
                    ) : (
                      <Text
                        style={[styles.autoFundLine, { color: colors.mutedForeground }]}
                        testID="autofund-flexible-unavailable"
                      >
                        {FLEXIBLE_AUTOFUND_COPY}
                      </Text>
                    )}
                  </>
                ) : autoFundAllowed ? (
                  <>
                    <Text style={[styles.autoFundLine, { color: colors.mutedForeground }]}>
                      Move a set amount into this vault on a schedule, so you do not have to remember.
                    </Text>
                    <Button
                      title="Set up automatic funding"
                      variant="outline"
                      onPress={startAutoFund}
                      testID="button-autofund-start"
                    />
                  </>
                ) : (
                  <Text
                    style={[styles.autoFundLine, { color: colors.mutedForeground }]}
                    testID="autofund-flexible-unavailable"
                  >
                    {FLEXIBLE_AUTOFUND_COPY}
                  </Text>
                )}

                {}
                {occurrences.length > 0 ? (
                  <View style={styles.occList}>
                    <Text style={[styles.occHeading, { color: colors.mutedForeground }]}>
                      Recent funding
                    </Text>
                    {occurrences.slice(0, 5).map((occ) => {
                      const tone = occurrenceTone(occ);
                      return (
                        <View key={occ.id} style={styles.occRow} testID={`autofund-occurrence-${occ.id}`}>
                          <Feather
                            name={
                              tone === 'positive'
                                ? 'check-circle'
                                : tone === 'warning'
                                  ? 'alert-circle'
                                  : 'minus-circle'
                            }
                            size={14}
                            color={
                              tone === 'positive'
                                ? colors.primary
                                : tone === 'warning'
                                  ? colors.warning
                                  : colors.mutedForeground
                            }
                          />
                          <View style={styles.occBody}>
                            <Text style={[styles.occText, { color: colors.foreground }]}>
                              {occurrenceSentence(occ, formatNaira)}
                            </Text>
                            {occ.scheduledFor ? (
                              <Text style={[styles.occDate, { color: colors.mutedForeground }]}>
                                {formatReadableDate(occ.scheduledFor)}
                              </Text>
                            ) : null}
                          </View>
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            )}
          </>
        )}

        {}
        {mode === 'auto-fund' && step === 'amount' && (
          <>
            <Text style={[styles.autoFundIntro, { color: colors.mutedForeground }]}>
              {schedule ? 'Change how this vault funds itself.' : 'Fund this vault automatically.'}
            </Text>
            <VaultAutoFundForm
              draft={draft}
              onChange={setDraft}
              maxMonthlyDay={maxMonthlyDay}
              error={draftError}
            />
            <Button
              title="Continue"
              onPress={confirmAutoFund}
              disabled={!draft.amount || Number.parseFloat(draft.amount) <= 0}
              testID="button-autofund-continue"
            />
          </>
        )}

        {mode === 'auto-fund' && step === 'pin' && (
          <>
            <PinStepUp
              title="Confirm your automatic funding"
              summary={`${formatNaira(Number.parseFloat(draft.amount) || 0)} into ${
                vault?.name ?? 'this vault'
              }. ${cadenceSentence(draft.frequency, draft.executionDay, draft.executionHour)}.`}
              note="Your PIN authorises the whole schedule, not one payment. You can pause or stop it any time, and nothing moves if your wallet is short."
              onComplete={handleAutoFundSave}
              onBack={goBack}
              error={pinError}
              loading={loading}
            />
            <ProcessingOverlay
              visible={loading}
              summary={`Setting up automatic funding for ${vault?.name ?? 'your vault'}`}
            />
          </>
        )}

        {}
        {mode === 'deposit' && step === 'amount' && (
          <>
            {}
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
            {}
            <PinStepUp
              summary={`Move ${formatNaira(depositValue)} from your wallet into this vault.`}
              onComplete={handleDeposit}
              onBack={goBack}
              error={pinError}
              loading={loading}
            />
            {}
            <ProcessingOverlay visible={loading} summary={`Saving ${formatNaira(depositValue)} to ${vault?.name ?? 'your vault'}`} />
          </>
        )}

        {}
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
                  {quote.penalty <= 0 ? (
                    <View style={styles.quoteRow}>
                      <Text style={[styles.quoteLabel, { color: colors.mutedForeground }]}>
                        {quote.lockUntil ? 'No penalty — the lock has ended' : 'No penalty — flexible vault'}
                      </Text>
                      <Text style={[styles.quoteValue, { color: colors.mutedForeground }]}>{formatNaira(0)}</Text>
                    </View>
                  ) : null}
                  <View style={[styles.quoteRow, styles.quoteTotal, { borderTopColor: colors.border }]}>
                    <Text style={[styles.quoteTotalLabel, { color: colors.foreground }]}>You'll receive</Text>
                    <Text style={[styles.quoteTotalValue, { color: colors.foreground }]}>{formatNaira(quote.payout)}</Text>
                  </View>
                </View>

                {}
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
                    This vault is locked until {formatReadableDate(quote.lockUntil)}.
                    Breaking it early is what triggers the {quote.penaltyRateLabel} penalty.
                  </Text>
                ) : null}
              </>
            ) : null}

            {}
            <Button
              title={
                quote && quote.payout <= 0
                  ? 'Nothing to withdraw'
                  : quote
                    ? `Withdraw ${formatNaira(quote.payout)}`
                    : 'Payout unavailable'
              }
              onPress={confirmAmount}
              disabled={!quote || quoteQ.isLoading || quote.payout <= 0}
              testID="button-vault-withdraw-continue"
            />
            {quote && quote.payout <= 0 ? (
              <Text style={[styles.inlineHint, { color: colors.mutedForeground }]}>
                This vault is empty. Add money to it, or close it from the vault screen.
              </Text>
            ) : null}
          </>
        )}

        {mode === 'withdraw' && step === 'pin' && (
          <>
            {}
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

      {}
      <AppDialog
        visible={!!dialog}
        tone={dialog?.tone}
        title={dialog?.title ?? ''}
        message={dialog?.message}
        actions={dialog?.actions}
        onDismiss={() => setDialog(null)}
      />
    </View>
  );
}

/**
 * Automatic funding on a vault that has been emptied: one line saying what happened, and the funding
 * history as a short list — no "Set up" button on a vault that is being, or has been, withdrawn.
 *
 * While the withdrawal is still pending the schedule is only paused: cancelling the withdrawal
 * reinstates it (api-server vault/autoFund.ts reinstateSchedulesForVault), so the copy says so.
 */
function EmptiedVaultFunding({
  pending,
  stoppedAt,
  hadSchedule,
  occurrences,
}: {
  pending: boolean;
  stoppedAt: string | Date | null;
  hadSchedule: boolean;
  occurrences: ReturnType<typeof toAutoFundOccurrences>;
}) {
  const colors = useColors();
  const funded = occurrences.filter((o) => occurrenceTone(o) === 'positive');
  if (!hadSchedule && funded.length === 0) return null;

  const line = pending
    ? 'Automatic funding is paused while this withdrawal is on its way. Cancel the withdrawal and it starts again.'
    : `Automatic funding stopped when you withdrew from this vault${stoppedAt ? ` on ${formatReadableDate(stoppedAt)}` : ''}.`;

  return (
    <View
      style={[styles.autoFundCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}
      testID="vault-auto-fund-emptied"
    >
      <View style={styles.autoFundHead}>
        <Feather name="repeat" size={16} color={colors.mutedForeground} />
        <Text style={[styles.autoFundTitle, { color: colors.foreground }]}>Automatic funding</Text>
        <View style={[styles.pill, { backgroundColor: `${colors.mutedForeground}1F` }]}>
          <Text style={[styles.pillText, { color: colors.mutedForeground }]}>{pending ? 'Paused' : 'Stopped'}</Text>
        </View>
      </View>
      {hadSchedule ? (
        <Text style={[styles.autoFundStopped, { color: colors.mutedForeground }]} testID="autofund-emptied-line">
          {line}
        </Text>
      ) : null}
      {funded.length > 0 ? (
        <View style={styles.occList}>
          <Text style={[styles.occHeading, { color: colors.mutedForeground }]}>Recent funding</Text>
          {funded.slice(0, 3).map((occ) => (
            <View key={occ.id} style={styles.occRowCompact}>
              <Text style={[styles.occDate, { color: colors.mutedForeground }]}>
                {occ.scheduledFor ? formatReadableDate(occ.scheduledFor) : '—'}
              </Text>
              <Text style={[styles.occAmount, { color: colors.foreground }]}>{formatNaira(occ.amount)}</Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  lockTerms: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingHorizontal: 4 },
  lockTermsText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  occRowCompact: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 2 },
  occAmount: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  stateWrap: { paddingVertical: 40, alignItems: 'center', gap: 10 },
  stateTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  stateBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, textAlign: 'center', lineHeight: 18 },
  retry: { marginTop: 6, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, paddingHorizontal: 18, paddingVertical: 9 },
  retryText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },

  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  content: { paddingHorizontal: 20, paddingTop: 20, gap: 16, flexGrow: 1 },
  pinStepContent: { paddingHorizontal: 0, paddingTop: 0, paddingBottom: 0, gap: 0 },
  statsCard: { paddingHorizontal: 16, borderWidth: StyleSheet.hairlineWidth },
  statRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 16,
    paddingVertical: 13,
  },
  statLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  // `flexShrink: 1` so a long amount takes space from the label rather than overflowing the card,
  // and right-aligned so the figures line up down the column and can be compared at a glance.
  statValue: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 15,
    flexShrink: 1,
    textAlign: 'right',
  },
  actionRow: { flexDirection: 'row', gap: 12 },
  halfBtn: { flex: 1 },
  fullBtn: { flex: 1 },
  closeVaultBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
    marginTop: 4,
  },
  closeVaultText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  thirdBtn: { flex: 1, minWidth: 0, paddingHorizontal: 4 },
  stackedBtn: { flex: 0, width: '100%', minWidth: '100%', paddingHorizontal: 12 },
  autoFundCard: { borderWidth: 1, padding: 16, gap: 12 },
  autoFundHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  autoFundTitle: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  pill: { paddingHorizontal: 10, paddingVertical: 3, borderRadius: 999 },
  pillText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11, letterSpacing: 0.3 },
  autoFundLine: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14, lineHeight: 20 },
  autoFundNext: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: -6 },
  autoFundStopped: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    lineHeight: 19,
    marginTop: -6,
  },
  autoFundActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  autoFundActionsStacked: { flexDirection: 'column', alignItems: 'stretch' },
  autoFundIntro: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20 },
  occList: { gap: 10, marginTop: 4 },
  occHeading: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  occRow: { flexDirection: 'row', gap: 9, alignItems: 'flex-start' },
  occBody: { flex: 1, gap: 2 },
  occText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 18 },
  occDate: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  closedNote: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, textAlign: 'center' },
  field: { gap: 6 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
  inlineHint: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, lineHeight: 18, marginTop: -4 },

  pendingCard: { padding: 16, borderWidth: StyleSheet.hairlineWidth, gap: 10 },
  pendingHead: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  pendingTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  pendingAmount:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 26 },
  pendingBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  pendingFine: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17 },
  notice: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, lineHeight: 18, padding: 14, borderWidth: StyleSheet.hairlineWidth },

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

export default function VaultDetailScreenRoute() {
  return <VaultDetailScreen key={useScreenInstance('/vault-detail')} />;
}
