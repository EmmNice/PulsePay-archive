import React, { useState } from 'react';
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
} from '@/lib/vaultLogic';

type Mode = 'detail' | 'deposit' | 'withdraw' | 'auto-fund';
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

function VaultDetailScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { width, fontScale } = useWindowDimensions();
  const stackAutoFundActions = width < 380 || fontScale >= 1.2;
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

  /** The auto-fund form's working copy. Never the server's row — see `startAutoFund`. */
  const [draft, setDraft] = useState<AutoFundDraft>(emptyDraft);
  const [draftError, setDraftError] = useState('');
  /** True while a pause/resume/stop is in flight, so the buttons cannot be double-tapped. */
  const [autoFundBusy, setAutoFundBusy] = useState(false);
  /** Confirmation and result dialogs — closing a vault is irreversible, so it is confirmed. */
  const [dialog, setDialog] = useState<{
    tone?: DialogTone;
    title: string;
    message?: string;
    actions?: DialogAction[];
  } | null>(null);
  /** True while the close request is in flight, so the option cannot be tapped twice. */
  const [closing, setClosing] = useState(false);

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

  /**
   * The auto-fund schedule for this vault, and what it has actually done.
   *
   * One request for both, because they are read together and a customer looking at "next funding on
   * the 1st" needs last month's outcome beside it — a schedule that says it is active while every
   * recent occurrence says "your wallet was short" is telling half a story.
   */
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
        /*
         * The schedule that ENDED, and only sent when there is no live one. See the route's own
         * comment for why: a cancelled schedule used to be filtered out of the response entirely,
         * so this screen showed "Move a set amount into this vault on a schedule" — the never-set-up
         * copy — over a standing instruction the platform itself had stopped.
         */
        stoppedSchedule: toStoppedAutoFund(res?.stoppedSchedule ?? null),
        occurrences: toAutoFundOccurrences(res?.occurrences),
      };
    },
    enabled: !!params.id,
  });
  const schedule = autoFundQ.data?.schedule ?? null;
  const stoppedSchedule = autoFundQ.data?.stoppedSchedule ?? null;
  const occurrences = autoFundQ.data?.occurrences ?? [];

  /**
   * The server's own rules for the form.
   *
   * Fetched, not hardcoded. The 1–28 cap has a reason (a date that exists in February) and a client
   * that bakes in 28 will not know when the server's rule changes — the same argument as the fee
   * preview above. `staleTime: Infinity` because these do not change within a session.
   */
  const limitsQ = useQuery({
    queryKey: ['vault-auto-fund-limits'],
    queryFn: () => api.get<{ maxMonthlyDay: number }>('/api/vault/auto-fund/limits'),
    staleTime: Infinity,
  });
  /*
   * 28 as the fallback and not 31. If the limits request fails the form still has to work, and the
   * safe direction is the value that every month has — offering the 31st and letting the server
   * refuse it would make the failure the customer's problem.
   */
  const maxMonthlyDay = limitsQ.data?.maxMonthlyDay ?? 28;

  /** Everything a vault movement can change. Refetching one query left the rest stale. */
  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ['vault', params.id] });
    void queryClient.invalidateQueries({ queryKey: ['vaults'] });
    void queryClient.invalidateQueries({ queryKey: ['vault-payouts'] });
    void queryClient.invalidateQueries({ queryKey: ['wallet'] });
    void queryClient.invalidateQueries({ queryKey: ['transactions'] });
    /*
     * Included because closing a vault CANCELS its schedule server-side, in the same transaction as
     * the withdrawal. Leaving this query stale would show an active schedule on a vault that has just
     * been closed — the exact inconsistency the server-side deactivation exists to prevent.
     */
    void queryClient.invalidateQueries({ queryKey: ['vault', params.id, 'auto-fund'] });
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

  /**
   * Close an empty vault, after confirming.
   *
   * Confirmed because it cannot be undone — there is no reopen, and the vault leaves the list the
   * moment this succeeds. Not PIN-gated, because an empty vault holds no money and the server
   * proves it is empty as a compare-and-set rather than trusting this screen; a money-grade prompt
   * in front of an action with no money in it teaches customers to type their PIN on request.
   *
   * `closing` guards the double tap: a second request would arrive after the vault had gone and
   * answer "not found", which reads as a failure on an action that had just worked.
   */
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
              /*
               * Back to the list rather than staying here. This screen's whole subject has just
               * ceased to exist, and every control on it would answer "not found".
               */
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

  /** Commit an amount and move to the PIN step, minting the key for this intent. */
  const confirmAmount = () => {
    setPinError('');
    setIdemKey(newIdempotencyKey());
    setStep('pin');
  };

  /**
   * Open the auto-fund form, seeded from the existing schedule if there is one.
   *
   * Seeded, not blank. Editing a schedule from an empty form means every field the customer is not
   * changing has to be retyped from memory, and a mistyped one they did not mean to touch becomes a
   * different standing instruction.
   */
  const startAutoFund = () => {
    setPinError('');
    setNotice('');
    setDraftError('');
    setDraft(schedule ? draftFromSchedule(schedule) : emptyDraft());
    setIdemKey(null);
    setStep('amount');
    setMode('auto-fund');
  };

  /** Validate locally, then move to the PIN. The server validates again — see `checkDraft`. */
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

  /**
   * Create or replace the schedule.
   *
   * PIN-authorised, because setting one up IS the authorisation — a mandate for an indefinite series
   * of debits, which is a bigger decision than any single transfer. Every occurrence afterwards runs
   * on this one approval.
   *
   * `PATCH` when a schedule already exists rather than POST: the server holds at most one live
   * schedule per vault behind a unique index, so a second POST is a 409 and not a replacement.
   */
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

  /**
   * Pause, resume or stop.
   *
   * No PIN, matching the routes. Pausing and stopping move no money — putting friction in front of
   * STOPPING a debit is the one place it is actively harmful. Resuming restarts an instruction the
   * customer already PIN-authorised, into their own vault.
   *
   * The error is shown in place rather than thrown away: "that vault is closed, so its funding cannot
   * be resumed" is a state the customer has to be told about, not a silent no-op.
   */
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

  /**
   * Confirm before stopping automatic funding, because stopping it cannot be undone.
   *
   * `cancelled` is terminal on the server — the edit route, the pause route and the resume route all
   * refuse a cancelled schedule, and the one reinstatement path applies only to a schedule killed by a
   * vault withdrawal. So the dialog states the two things a customer needs to weigh: the money already
   * saved is untouched, and the schedule itself is not coming back.
   *
   * "Keep saving" rather than "Cancel" as the dismissive label: on a dialog about stopping something,
   * a button reading "Cancel" is genuinely ambiguous about which thing it cancels.
   */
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
            ) : pending ? null : vault.balance <= 0 ? (
              /*
                ── AN EMPTY VAULT: DEPOSIT, OR CLOSE IT ────────────────────────────
                
                No Withdraw button, by the same argument the comment above makes about a closed
                vault: it could only ever return "there is nothing to withdraw". Before this it was
                offered, it was tappable, and it went through — retiring the vault, cancelling its
                auto-funding and emailing a receipt for ₦0.00.
                
                And "Close this vault", which is the missing exit. A vault created by mistake had no
                removal path at all: no close endpoint, no delete control, and the only way out was
                the ₦0.00 withdrawal that is now correctly refused. Offered ONLY at a zero balance —
                a funded vault has to be withdrawn from first, so that closing can never be a second
                way to move money out of one.
              */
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

            {/*
              ── AUTOMATIC FUNDING ──────────────────────────────────────────────
              
              Hidden on a closed vault. A closed vault's schedule is already cancelled server-side, in
              the same transaction as the withdrawal, so offering to set one up here would be offering
              a control whose only possible answer is "vault not found or already closed" — the same
              mistake the Deposit and Withdraw buttons above used to make.
              
              A withdrawal in flight is DIFFERENT and the panel stays visible: that withdrawal is
              cancellable for thirty minutes, and cancelling it brings the schedule back paused. A
              customer deciding whether to cancel needs to see what they are getting back.
            */}
            {vault.status !== 'broken' ? (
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
                    /*
                      "Stopped", not "Off" and not blank. The state this card was in before is what
                      the report was about: no pill at all, over copy that read as *never set up*.
                      A neutral pill rather than a red one — the schedule ending is not an error, and
                      the sentence below it carries the cause.
                    */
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
                    {/*
                      The next date, and only when it is actually going to happen. Showing one on a
                      paused schedule would state a debit that is not coming.
                    */}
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
                      {/*
                        ── STOP IS IRREVERSIBLE, SO IT ASKS ──────────────────────
                        
                        Reported: *"please, some sensitive thing, make sure there is a warning — right
                        for vault, if mistakenly touch Stop."* The same correction already applied to
                        freezing a card ("it should not be automatic because I mistakenly tap there"),
                        and it matters more here, because a cancelled schedule is TERMINAL.
                        
                        There is no undo. `cancelled` is a terminal status: the edit route refuses a
                        cancelled row, the pause/resume route refuses it, and the only reinstatement
                        path in the server runs when a vault WITHDRAWAL is cancelled — it does not
                        apply to a schedule the customer stopped. So one mistaken tap on a `ghost`
                        button, sitting between "Change" and nothing, ends an automatic saving habit
                        that then has to be set up again from memory.
                        
                        Pause is deliberately left un-confirmed: it is reversible in one tap and
                        confirming everything is how customers learn to dismiss dialogs without
                        reading them.
                      */}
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
                  /*
                    ── A SCHEDULE THAT ENDED IS NOT A SCHEDULE THAT NEVER EXISTED ────
                    
                    Reported: *"the Vault screen shows a cancelled Auto-Fund schedule as 'Never set
                    up'"*. This branch is the fix's visible half. Before it, `schedule === null` had
                    exactly one rendering — the invitation to set one up — and that same invitation
                    was shown to a customer whose standing instruction the platform had ended by
                    itself when their vault closed. The screen was not being vague, it was stating
                    something untrue.
                    
                    Three things, in the order a customer asks them: what it was doing, why it
                    stopped, and when. The cadence is past tense ("Was moving ₦5,000 every day at
                    9am") so nothing here can be misread as a debit still coming.
                    
                    The set-up button stays, unchanged, because it is still the only thing that can
                    be done from here — `cancelled` is terminal, so there is no resume to offer and
                    pretending otherwise would be a button that can only return a 409. The stopped
                    card REPLACES the empty state rather than sitting above it: two blocks both
                    talking about automatic funding, one in the past and one in the imperative, is
                    how the "Recent funding" list ended up needing its own explanation.
                  */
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
                    <Button
                      title="Set up automatic funding"
                      variant="outline"
                      onPress={startAutoFund}
                      testID="button-autofund-start"
                    />
                  </>
                ) : (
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
                )}

                {/*
                  ── WHAT IT HAS ACTUALLY DONE ──────────────────────────────────
                  
                  Shown even when there is no live schedule, because these rows are the record of real
                  debits. Hiding them behind the schedule's existence would make past money disappear
                  from the screen that explains it.
                  
                  A skipped occurrence is not hidden either. Silence is indistinguishable from success
                  here, and "your wallet had ₦300" is the whole reason the customer's vault is lower
                  than they expected.
                */}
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
            ) : null}
          </>
        )}

        {/*
          Auto-fund is two steps, exactly like a deposit: configure, then authorise. The PIN never
          appears beside an unconfirmed form.
        */}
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
              /*
                Gated on the amount only. The rest of the form always holds a valid value — the
                frequency chips cannot be unset and `setFrequency` fixes the day — so disabling on a
                full validation pass would leave the button dead with nothing on screen explaining
                why. Everything else is reported by `confirmAutoFund` as a sentence.
              */
              disabled={!draft.amount || Number.parseFloat(draft.amount) <= 0}
              testID="button-autofund-continue"
            />
          </>
        )}

        {mode === 'auto-fund' && step === 'pin' && (
          <>
            <PinStepUp
              /*
                The summary is the SAME sentence the form previewed and the card will show. What is
                approved has to be what was displayed — a confirmation that paraphrases the thing it
                is confirming is how a customer authorises a schedule they did not read.
              */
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
                    This vault is locked until {formatReadableDate(quote.lockUntil)}.
                    Breaking it early is what triggers the {quote.penaltyRateLabel} penalty.
                  </Text>
                ) : null}
              </>
            ) : null}

            {/*
              Confirmation is blocked until the server has quoted the cost. Letting the customer
              confirm against a placeholder would be agreeing to a charge they were never shown.

              ── AND blocked when there is nothing to withdraw ─────────────────────
              This gate read `!quote || quoteQ.isLoading`, which tests whether a quote ARRIVED and
              never what it says. An empty vault is quoted honestly as `payout: 0`, so the screen
              offered a live "Withdraw ₦0.00" button — and tapping it really did retire the vault,
              cancel its auto-funding and email a receipt for nothing. See `withdrawFromVault`,
              which now refuses this on the server; this is the half that stops the customer being
              shown the option at all.

              The deposit button on this same screen has always been gated `depositValue > 0`. Only
              withdraw was missing it, because deposit takes an amount from the customer and
              withdraw takes one from the server — and a figure from our own API reads as
              trustworthy in a way a typed one does not.
            */}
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

      {/*
        Outside the ScrollView so the dialog is not scrolled with the content behind it, and last so
        it renders above everything. Same placement and same component as the card screens.
      */}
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
  fullBtn: { flex: 1 },
  /*
   * A quiet destructive control: an icon and muted text rather than a filled button. Closing an
   * empty vault is a tidy-up, not a decision the screen should be pushing the customer toward, and
   * a prominent red button next to Deposit would read as the primary action on the screen.
   */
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
  autoFundTitle: { flex: 1, fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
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

/*
 * ── FRESH ON RE-ENTRY ────────────────────────────────────────────────────────
 *
 * The screen above is unchanged; it is simply no longer the default export. The wrapper keys it on
 * `useScreenInstance`, so leaving the route discards the instance and coming back mounts a new one
 * with no leftover error, no half-filled form, no open sheet and no stale spinner.
 *
 * A remount rather than a reset function, because a reset function is a hand-maintained list of
 * fields and the day somebody adds one and forgets the list is the day the bug returns. See the
 * hook's docblock for why the trigger is route departure and not blur.
 */
export default function VaultDetailScreenRoute() {
  return <VaultDetailScreen key={useScreenInstance('/vault-detail')} />;
}
