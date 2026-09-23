import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import * as Clipboard from 'expo-clipboard';
import { useColors } from '@/hooks/useColors';
import { api, ApiError, newIdempotencyKey } from '@/lib/api';
import { describePinWeakness } from '@/lib/pinPolicy';
import { Banner } from '@/components/StateViews';
import { CardItem } from '@/components/CardItem';
import { AppDialog, type DialogAction, type DialogTone } from '@/components/AppDialog';
import { PinStepUp } from '@/components/PinStepUp';
import { CurrencyInput } from '@/components/CurrencyInput';
import { Button } from '@/components/Button';
import {
  computeFundPreview,
  formatCardAmount,
  type CardFx,
  type WithdrawPreview,
} from '@/lib/cardFx';
import { toUserMessage } from '@/lib/errors';
import { describeControlChange } from '@/lib/cardControlsSummary';
import { formatReadableDate, formatReadableTime } from '@/lib/displayFormatters';
import { PinPad } from '@/components/PinPad';
import { MerchantMark } from '@/components/MerchantMark';
import {
  merchantLocation,
  transactionTitle,
  ownOperationLabel,
  type CardTransaction,
} from '@/lib/cardMerchants';
import type { Card, CardReveal, MerchantToken } from '@/lib/types';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { CARD_SECTION_ROUTES } from '@/context/CardSessionContext';

/**
 * The withdraw response envelope.
 *
 * `pending` is the field that matters and the one this screen used to throw away: for an
 * issuer that confirms by webhook — which is every Swerv USD card — a successful call means
 * ACCEPTED, not settled. Reporting it as done sends the customer to look for money that has
 * not arrived yet.
 *
 * Note the card is nested under `card` rather than spread at the top level, unlike
 * freeze/unfreeze/fund. Assuming otherwise gives you an object whose `.status` and
 * `.balance` are undefined.
 */
interface WithdrawResult {
  card: Card;
  amountNgn: number;
  pending: boolean;
  status: 'PENDING_CONFIRMATION' | 'COMPLETED';
  withdrawalId: number;
  conversion?: {
    amountUsd: number;
    grossNgn: number;
    feeNgn: number;
    amountNgn: number;
    baseRate: number;
    effectiveRate: number;
  };
}

/**
 * Card detail — balance, fund, withdraw, reveal, and Card Settings.
 *
 * A port of web's detail screen and its settings sheet, which mobile did not have
 * at all: freezing, the card PIN, spending controls, connected subscriptions and
 * termination were all web-only, so the same account could do materially different
 * things depending on which app was open.
 *
 * ## The funding bug this rewrite fixes
 *
 * The amount field and the PIN pad were on screen together, and the handler
 * verified the PIN BEFORE it validated the amount. Two consequences, both reported:
 *
 *   • A customer who had not typed an amount could enter their PIN and be shown
 *     "Enter a valid amount" directly beneath the PIN dots — which reads as
 *     "your PIN is wrong".
 *   • It had already spent a real attempt against the counter that pauses money-out
 *     for 24 hours after five failures. An amount typo could cost a day of
 *     transfers.
 *
 * And it did not work even when everything was right: the PIN went to
 * `/api/pin/verify` and the funding request was then posted WITHOUT it, while the
 * route is wrapped in `requirePinForDebit`, which reads `req.body.pin`. Every
 * attempt was refused with `PIN_REQUIRED`.
 *
 * So: the amount and the FX quote are fully validated first, the PIN is asked for
 * on its own step that states what it authorises, and the PIN travels WITH the
 * debit so the server verifies it once.
 */
type Mode =
  | 'detail'
  | 'fund'
  | 'fund-pin'
  | 'withdraw'
  | 'withdraw-pin'
  /** Authorising a change to the card's spend controls. See `updateControls`. */
  | 'controls-pin'
  | 'reveal-pin'
  | 'settings'
  /** Set or change the CARD PIN — the one used at ATMs, POS and online. */
  | 'card-pin'
  /** Online payments, contactless, per-transaction limit. */
  | 'card-controls'
  /** Merchants holding a stored-credential token against this card. */
  | 'merchants'
  /** What this card was spent on, by merchant. */
  | 'transactions'
  /**
   * One card transaction, in full. Reached by tapping a row in `'transactions'`.
   *
   * ## Why a MODE and not a route
   *
   * Two hazards rule out pushing a screen, and both are specific to this file.
   *
   * `/transaction-detail` resolves its id against the WALLET `transactions` table.
   * `card_transactions.id` is an independent sequence, so a card transaction #146 and a wallet
   * transaction #146 both exist and pushing the card id would render somebody's unrelated
   * transfer as though it were this card charge. That is a correctness hazard, not a cosmetic
   * one.
   *
   * And ANY new route would sit outside `CARD_SECTION_PREFIXES` (`context/CardSessionContext`),
   * so navigating to it would count as leaving the card section: the PIN session re-locks and
   * `useScreenInstance` remounts these screens, losing `mode` and the reveal state. The customer
   * would come back from a receipt to a re-locked card.
   *
   * A mode has neither problem, needs no new endpoint (the row is already in `txQ.data`), and is
   * the idiom `'merchants'` and `'transactions'` already established here. `HEADER_TITLES` is a
   * `Record<Mode, string>`, so the compiler refuses a mode with no title.
   */
  | 'transaction-detail'
  /** The transaction PIN that authorises irreversible termination. */
  | 'terminate-pin';

/**
 * Where the CARD PIN flow is up to.
 *
 * Three steps because two different secrets are involved and conflating them would
 * be a real hazard — see the note on `PinStepUp`'s `title`. The customer chooses a
 * new CARD PIN, confirms it, and then authorises the change with their
 * TRANSACTION PIN, which is what the server requires (`pin` + `transferPin`).
 */
type CardPinStep = 'enter' | 'confirm' | 'authorise';

/** "4514 1712 3456 5647" — grouped for reading. The raw digits are what gets copied. */
function groupPan(pan?: string | null): string {
  const digits = (pan ?? '').replace(/\s+/g, '');
  return digits ? digits.replace(/(.{4})/g, '$1 ').trim() : '';
}

function CardDetailScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { cardId, intent } = useLocalSearchParams<{ cardId: string; intent?: string }>();

  const [mode, setMode] = useState<Mode>('detail');
  /**
   * Which card transaction the `'transaction-detail'` mode is showing.
   *
   * The ID, not the row. The row is looked up from `txQ.data` on every render, so if the list
   * refetches while a receipt is open the receipt shows the FRESH values — a PENDING charge that
   * settles updates in place instead of the customer reading a stale snapshot of their own money.
   *
   * Discarded on leaving the card section along with everything else, by the `useScreenInstance`
   * remount at the bottom of this file.
   */
  const [selectedTxId, setSelectedTxId] = useState<number | null>(null);
  const [fundAmount, setFundAmount] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [pinError, setPinError] = useState('');
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState<CardReveal | null>(null);
  const [actionError, setActionError] = useState('');
  /*
   * Dialogs are state, not a fire-and-forget call.
   *
   * These were ten `Alert.alert(...)` calls, which render the OS dialog — a grey
   * Material box on Android with no relationship to anything else on screen. Holding the
   * dialog here means it is part of what this screen is showing, so two cannot race, and
   * a handler that navigates can run after the dialog has closed rather than behind it.
   */
  const [dialog, setDialog] = useState<{
    tone?: DialogTone;
    title: string;
    message?: string | null;
    actions?: DialogAction[];
  } | null>(null);

  // Card PIN flow
  const [cardPinStep, setCardPinStep] = useState<CardPinStep>('enter');
  const [newCardPin, setNewCardPin] = useState('');
  const [cardPinError, setCardPinError] = useState('');
  /** Weak-PIN advisory for the chosen card PIN. Warns, never blocks — see below. */
  const [cardPinWarning, setCardPinWarning] = useState('');

  // Card controls
  const [limitInput, setLimitInput] = useState('');

  /** Whether the "Add to {wallet}" steps are expanded. Purely presentational, so plain local state. */
  const [showWalletSteps, setShowWalletSteps] = useState(false);

  const cardsQ = useQuery({
    queryKey: ['cards'],
    queryFn: () => api.get<Card[]>('/api/cards'),
  });

  const card = useMemo(
    () => cardsQ.data?.find((c) => c.cardId === cardId),
    [cardsQ.data, cardId],
  );

  const isUsd = card?.currency === 'USD';

  /*
   * The withdrawal quote, from the server.
   *
   * Only while the withdraw form is open and only for a positive amount, so typing does not
   * fire a request per keystroke against an empty field. `staleTime: 0` matches the funding
   * preview: an operator can change the rate at any moment and a cached quote would show a
   * figure the server will not honour.
   */
  const withdrawAmountNum = parseFloat(withdrawAmount);
  const withdrawPreview = useQuery({
    queryKey: ['card-withdraw-preview', cardId, withdrawAmount],
    queryFn: () =>
      api.get<WithdrawPreview>(
        `/api/cards/${cardId}/withdraw/preview?amount=${encodeURIComponent(withdrawAmount)}`,
      ),
    enabled: mode === 'withdraw' && Number.isFinite(withdrawAmountNum) && withdrawAmountNum > 0,
    staleTime: 0,
    retry: false,
  });

  /*
   * Live rate — only for a USD card, only while funding. `staleTime: 0` matches
   * web: an operator can change the rate at any time, so a rate cached from an
   * earlier visit must not be presented as current.
   */
  const fxQ = useQuery({
    queryKey: ['cards-fx'],
    queryFn: () => api.get<CardFx>('/api/cards/fx'),
    enabled: (mode === 'fund' || mode === 'fund-pin') && isUsd,
    staleTime: 0,
  });

  /*
   * Is the "Add to Apple/Google Pay" guidance switched on?
   *
   * The operational kill-switch, separate from the card's own `tapToPayEligible` (a structural
   * USD-only fact). Only fetched for an eligible card, and cached for a while — it changes about as
   * often as any other control. Both must be true before the section renders, so a card that is not
   * eligible never even asks.
   */
  const walletProvisioningQ = useQuery({
    queryKey: ['cards-wallet-provisioning'],
    queryFn: () => api.get<{ enabled: boolean }>('/api/cards/wallet-provisioning'),
    enabled: !!card?.tapToPayEligible,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const walletProvisioningOn = !!card?.tapToPayEligible && walletProvisioningQ.data?.enabled === true;
  /** iOS adds to Apple Wallet for Apple Pay; Android to Google Wallet for Google Pay. */
  const walletName = Platform.OS === 'ios' ? 'Apple Wallet' : 'Google Wallet';
  const payName = Platform.OS === 'ios' ? 'Apple Pay' : 'Google Pay';

  const fundNgn = parseFloat(fundAmount);
  const fundPreview = useMemo(() => computeFundPreview(fxQ.data, fundNgn), [fxQ.data, fundNgn]);

  /** Everything that must be true before the PIN is worth asking for. */
  const fundAmountValid =
    Number.isFinite(fundNgn) && fundNgn > 0 && (!isUsd || (!!fxQ.data && !!fundPreview?.acceptable));


  const refreshCard = async () => {
    await queryClient.invalidateQueries({ queryKey: ['cards'] });
    await queryClient.invalidateQueries({ queryKey: ['wallet'] });
    await queryClient.invalidateQueries({ queryKey: ['transactions'] });
  };

  const resetPinState = () => {
    setPinError('');
    setAttemptsLeft(null);
  };

  /**
   * Interpret a PIN-gate rejection, keeping the customer on the PIN step.
   *
   * Returns true when it was a PIN problem and has been handled. The four codes
   * come from `pinGate.ts` and each needs different treatment — a wrong PIN is
   * retryable with a budget, no PIN configured needs a setup trip, and a lockout is
   * not retryable at all, so showing a keypad would be a dead end.
   */
  const handlePinFailure = (err: any): boolean => {
    const code = err instanceof ApiError ? err.code : err?.code;
    const data = err?.data ?? {};

    if (code === 'WRONG_PIN') {
      setAttemptsLeft(typeof data.attemptsLeft === 'number' ? data.attemptsLeft : null);
      setPinError(data.message ?? 'Incorrect transaction PIN.');
      return true;
    }
    if (code === 'PIN_REQUIRED') {
      setPinError('Your transaction PIN is required.');
      return true;
    }
    if (code === 'PIN_SETUP_REQUIRED') {
      setMode('detail');
      resetPinState();
      setDialog({
        tone: 'info',
        title: 'Set your transaction PIN',
        message:
          data.message ??
          'Set your 4-digit transaction PIN first. Your funds are safe — this is a one-time setup.',
        actions: [
          { label: 'Not now', quiet: true },
          { label: 'Set PIN', onPress: () => router.push('/security') },
        ],
      });
      return true;
    }
    /*
     * Termination verifies the transaction PIN with its own bcrypt comparison
     * rather than through `checkPinForDebit`, so it answers `PIN_INVALID` and
     * carries no attempt budget. Handled explicitly: falling through to the
     * generic branch would show "something went wrong" for a mistyped digit.
     */
    if (code === 'PIN_INVALID') {
      setAttemptsLeft(null);
      setPinError(data.message ?? 'Incorrect transaction PIN.');
      return true;
    }
    if (code === 'ACCOUNT_LOCKED') {
      setMode('detail');
      resetPinState();
      setDialog({
        tone: 'warning',
        title: 'Money-out is paused',
        message:
          data.message ??
          'Too many incorrect PIN attempts. Money-out is paused for 24 hours. You can still sign in and view your balance.',
      });
      return true;
    }
    return false;
  };

  /**
   * Fund. The PIN — or a biometric grant nonce — travels WITH the debit so the
   * server verifies it exactly once. `biometricAuthorization` is optional and
   * ignored server-side when absent, so this same function serves both the PIN
   * keypad's `onComplete` and `PinStepUp`'s `onBiometricAuthorized`.
   */
  const submitFund = async (pin?: string, biometricAuthorization?: string) => {
    setBusy(true);
    setPinError('');
    try {
      const result = await api.post<{ code?: string; message?: string }>(
        `/api/cards/${cardId}/fund`,
        {
          amountNgn: fundNgn,
          ...(pin ? { pin } : {}),
          ...(biometricAuthorization ? { biometricAuthorization } : {}),
          ...(isUsd && fundPreview ? { expectedUsd: fundPreview.amountUsd } : {}),
        },
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await refreshCard();
      setFundAmount('');
      resetPinState();
      setMode('detail');

      /*
       * ── A 202 is not a yes, on funding either ──────────────────────────────
       *
       * Same defect the freeze path already fixed, and for the same reason: `api.post`
       * resolves on any `ok` response, and 202 is `ok`. So the indeterminate funding branch —
       * wallet DEBITED, card deliberately NOT credited, reconciliation row queued — landed
       * here as a success haptic and a closed sheet. The customer saw their naira leave and
       * their card balance not move, with nothing said about it.
       *
       * This is not a rare edge. Every funding observed against the issuer's sandbox answers
       * PROCESSING rather than COMPLETED, for BOTH currencies, so the 202 is the ORDINARY
       * path and the silent-success bug fires on essentially every top-up.
       *
       * Copy follows the withdrawal dialog: passive, no time estimate (settlement arrives on
       * a provider webhook, and the reconciler sweeps for the ones that never come), and an
       * explicit instruction not to retry — a second attempt would debit the wallet again.
       */
      if (result?.code === 'FUNDING_CONFIRMING') {
        setDialog({
          tone: 'info',
          title: 'Funding in progress',
          /*
           * PulsePay's own voice. This said "is being confirmed with your card issuer", which
           * told the customer that their money was somewhere else, waiting on somebody else's
           * decision. No tier-one bank writes that: the customer banks with PulsePay, and who
           * PulsePay banks with is not their business. The status is stated, and it is PulsePay's
           * status to state.
           *
           * NO DURATION, AND NO PROMISE THAT IT FINISHES ON ITS OWN — and still in that voice, so
           * the status is stated without naming who PulsePay banks with.
           *
           * It said the balance "will update shortly" and "you will receive a notification once
           * it completes". Both were unconditional, and neither holds for the whole of this
           * branch. The reconciler does notify when it can SETTLE a funding — but it can only
           * settle one the issuer identified. When the issuer confirms a credit and returns no
           * transaction id, there is nothing to verify against (a reference can belong to several
           * events, and matching on amount and time is how the wrong funding gets settled), so
           * the row is closed by a person against issuer evidence. Promising a notification for
           * that case tells the customer to wait for something that may never arrive.
           *
           * What is kept is what is true and what they must act on: we are confirming it, the
           * balance has not changed yet, do not repeat the funding, and support can tell them
           * where it stands.
           */
          message:
            `Your ${formatCardAmount(fundNgn, 'NGN')} funding is being confirmed. Your card ` +
            'balance is unchanged for now — please do not repeat this funding. Contact support ' +
            'for an update.',
          actions: [{ label: 'Done' }],
        });
        return;
      }
    } catch (err: any) {
      if (handlePinFailure(err)) return;
      /*
       * The rate moved between preview and confirmation. The fix is "look at the
       * new number", not "try again", so the customer goes back to the amount step
       * where the new rate is displayed.
       */
      if (err instanceof ApiError && err.code === 'FX_RATE_CHANGED') {
        await queryClient.invalidateQueries({ queryKey: ['cards-fx'] });
        resetPinState();
        setMode('fund');
        setActionError('The rate changed. Please check the new amount and confirm again.');
        return;
      }
      setPinError(toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Reveal the full PAN and CVV. PIN-gated, server-side.
   *
   * A full card number plus CVV is spendable anywhere online, which makes this
   * more dangerous than a wallet transfer — and until now it was reachable with a
   * session alone. POST rather than GET because it carries a PIN and must never be
   * cached.
   */
  const submitReveal = async (pin?: string, biometricAuthorization?: string) => {
    setBusy(true);
    setPinError('');
    try {
      const r = await api.post<CardReveal>(`/api/cards/${cardId}/reveal`, {
        ...(pin ? { pin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      });
      setReveal(r);
      resetPinState();
      setMode('detail');
    } catch (err: any) {
      if (handlePinFailure(err)) return;
      setPinError(toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Withdraw back to the wallet. PIN-gated, server-side.
   *
   * This note used to say the opposite — "deliberately NO PIN" — on the reasoning that the
   * money moves from the customer's own card to their own wallet, so nothing leaves their
   * control, and that a prompt the server ignored would be theatre. The second half of that
   * was right and is why the OLD prompt was removed: it verified client-side and then sent
   * the request without the PIN, proving nothing.
   *
   * The first half was too narrow. A card withdrawal has an FX leg and a fee, and on this
   * codebase it is the action that produced reversal debt when an issuer clawed one back.
   * The route now carries `requirePinForDebit(getUserId, "card_withdraw")`, so the prompt
   * is real and the PIN travels with the request.
   */
  const submitWithdraw = async (pin?: string, biometricAuthorization?: string) => {
    const amount = parseFloat(withdrawAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      setActionError('Enter a valid amount.');
      return;
    }
    setBusy(true);
    setActionError('');
    setPinError('');
    try {
      const result = await api.post<WithdrawResult>(
        `/api/cards/${cardId}/withdraw`,
        {
          ...(isUsd ? { amountUsd: amount } : { amountNgn: amount }),
          /*
           * The PIN travels WITH the withdrawal, never verified separately first.
           * The server checks it once, as part of the debit — see `requirePinForDebit`
           * on the route. A client-side pre-check would be the exact thing that was
           * wrong here before, in reverse.
           */
          ...(pin ? { pin } : {}),
          ...(biometricAuthorization ? { biometricAuthorization } : {}),
        },
        /*
         * An idempotency key, which this call did not send.
         * A withdrawal is a debit against a card balance, and a customer who taps twice on
         * a slow connection must not get two. The server does fingerprint the body as a
         * fallback, but the fingerprint cannot distinguish "tapped twice" from "withdrew
         * the same amount again on purpose" — an explicit key can. Web already sent one.
         */
        { idempotencyKey: newIdempotencyKey() },
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await refreshCard();
      setWithdrawAmount('');
      setMode('detail');

      /*
       * Say whether the money has actually arrived.
       *
       * This is the part that was wrong: the response was discarded, so a withdrawal the
       * issuer has only ACCEPTED was reported to the customer as done. For a Swerv USD card
       * that is every withdrawal — settlement arrives later on a webhook — so the customer
       * would check their wallet, find nothing, and reasonably conclude the money was lost.
       *
       * `pending` is the server's own word for it, and the two outcomes get different copy.
       */
      const naira =
        typeof result?.amountNgn === 'number' ? formatCardAmount(result.amountNgn, 'NGN') : null;
      setDialog(
        result?.pending
          ? {
              /*
               * ── INSTITUTIONAL COPY, TO A SUPPLIED SPEC ────────────────────────────────
               *
               * Title, body and button are the wording signed off for this dialog. Two things about
               * it are deliberate and should not be "improved" back:
               *
               *   • "is being processed" / "will be credited", not "we're moving" / "will land".
               *     Passive, settled, institutional. A bank states the status of an instruction; it
               *     does not narrate its own activity.
               *   • No time estimate. The previous copy promised "usually within a few minutes",
               *     which this platform cannot honour: settlement arrives on a provider webhook,
               *     and when that webhook is lost the reconciler picks it up on a 15-minute sweep.
               *     Naming a duration we do not control is how "it didn't go through" gets reported
               *     four minutes later. The notification is the commitment instead, and it is one
               *     the code actually keeps.
               *
               * "main wallet" is the supplied wording and is kept as given.
               */
              tone: 'info',
              title: 'Withdrawal Processing',
              message:
                `Your ${formatCardAmount(amount, card?.currency ?? 'USD')} withdrawal is being processed.` +
                (naira
                  ? ` ${naira} will be credited to your main wallet shortly.`
                  : ' Your main wallet will be credited shortly.') +
                ' You will receive a notification once the transfer completes.',
              actions: [{ label: 'Done' }],
            }
          : {
              tone: 'success',
              title: 'Withdrawal complete',
              message: naira
                ? `${naira} has been added to your PulsePay wallet.`
                : 'The money has been added to your PulsePay wallet.',
            },
      );
    } catch (err: any) {
      /*
       * Two failures deserve more than the generic card message.
       *
       * A second withdrawal while one is still settling is refused with 409 — the customer
       * has done nothing wrong and needs to know it will be possible shortly, not that
       * something broke. And an indeterminate outcome carries `retryable: false`: the
       * issuer may already have moved the money, so telling the customer to try again is
       * the one instruction that could cost them twice.
       */
      /*
       * ── PIN AND LOCKOUT FAILURES FIRST, AND THIS LINE WAS MISSING ──────────────
       *
       * Reported: *"I am been restricted for transaction but I did transaction on card, it was silent,
       * no message or anything — I don't know whether because I am restricted."*
       *
       * That is exactly what this function did. `submitFund`, `submitTerminate`, the card controls and
       * the card-PIN flow all begin their catch with `handlePinFailure`; withdrawal was the one that
       * did not. So a server `ACCOUNT_LOCKED` never reached the dialog that explains money-out is
       * paused, fell through to the generic branch, and was written to `actionError` — which the
       * `withdraw-pin` step does not render (it renders `pinError`). The message was set into a state
       * nothing was displaying: the customer entered four digits and the screen simply sat there.
       *
       * This matters more since the card SECTION stopped honouring the money-out lock: a customer can
       * now reach the card screen while restricted, so the first they learn of it is here.
       */
      if (handlePinFailure(err)) return;

      const code = err?.code as string | undefined;
      if (code === 'WITHDRAWAL_ALREADY_PENDING' || code === 'WITHDRAWAL_UNDER_REVIEW') {
        setMode('detail');
        setDialog({
          tone: code === 'WITHDRAWAL_ALREADY_PENDING' ? 'info' : 'error',
          title:
            code === 'WITHDRAWAL_ALREADY_PENDING'
              ? 'A withdrawal is still settling'
              : 'Withdrawal under review',
          message: toUserMessage(err, 'card'),
        });
        return;
      }
      /*
       * Put the message where the customer is actually looking.
       *
       * `actionError` is rendered on the amount step; the PIN step renders `pinError`. Writing only to
       * `actionError` while the keypad is up is the silent-failure shape this function shipped with —
       * so when the authorisation step is what produced the error, it is surfaced there too. Both are
       * set rather than one chosen, because going back from the keypad must not lose the reason.
       */
      const message = toUserMessage(err, 'card');
      setActionError(message);
      if (pin || biometricAuthorization) setPinError(message);
    } finally {
      setBusy(false);
    }
  };

  /**
   * Freeze / unfreeze. Never PIN-gated: a protective action must be instant.
   *
   * ## Why the update is optimistic
   *
   * Somebody freezing a card is usually reacting to something — a charge they do not
   * recognise, a phone they have just realised is missing. In that moment the round
   * trip to the issuer is the difference between "it worked" and "did that go
   * through?", and a customer who is unsure taps again. So the card graphic changes
   * IMMEDIATELY: it goes to the dark frozen colourway with a CARD FROZEN pill across
   * it, which is a change nobody can miss.
   *
   * A success haptic fires alongside it — `notificationAsync`, not the lighter
   * `impactAsync` that was here, because this is a confirmation of a security action
   * rather than a button acknowledgement, and it needs to be felt when the phone is
   * being looked at rather than held.
   *
   * If the issuer refuses, the optimistic value is rolled back explicitly. Leaving a
   * card LOOKING frozen when it is still live is far worse than a moment's lag —
   * that is a customer believing they are protected when they are not.
   */
  /**
   * Ask before FREEZING. Unfreezing goes straight through.
   *
   * ## Why only one direction
   *
   * Reported: *"when someone want to freeze they card it should not be automatic because I mistakenly
   * tap there and the card was freeze."* The button sits directly under Fund and Withdraw, so a
   * mis-tap is easy — and freezing has a consequence the customer does not see until later: every
   * subscription and card payment on that card starts declining. A card frozen by accident looks like
   * a card that stopped working.
   *
   * Unfreezing is not confirmed, deliberately. It restores the normal state, an accidental unfreeze
   * costs nothing but a tap to put back, and somebody trying to make their card work again should not
   * be made to answer a question first. Confirmation belongs on the destructive direction only —
   * asking on both is how people learn to dismiss dialogs without reading them.
   */
  const confirmFreeze = () => {
    if (!card) return;
    // Already frozen, or mid-transition: no question to ask, and `toggleFreeze` handles the retry
    // labelling for a stuck transition.
    if (isFrozen) {
      void toggleFreeze();
      return;
    }
    setDialog({
      tone: 'warning',
      title: 'Freeze this card?',
      message:
        'Payments on this card will start being declined, including any subscriptions billed to it. ' +
        'You can unfreeze it yourself at any time.',
      actions: [
        // Quiet, and FIRST, so the default-looking option is the one that changes nothing.
        { label: 'Cancel', quiet: true },
        { label: 'Freeze card', onPress: () => void toggleFreeze() },
      ],
    });
  };

  const toggleFreeze = async () => {
    if (!card) return;
    /*
     * ── The direction comes from the SAME signal as the label ──────────────────
     *
     * This read `card.status === 'active'`, while every label on the screen is derived from
     * `isFrozen` (which reads the server's `state`). For any status that is neither `active` nor
     * `frozen` — `freeze_pending`, `unfreeze_pending` — the two disagreed, and the disagreement was
     * the reported bug: the settings row said "Freeze Card" on a card the face called FROZEN BY YOU,
     * and tapping it POSTed /unfreeze. Then the optimistic write set `status: 'active'` without
     * touching `state`, so a second tap computed `freezing === true` and re-froze the card the
     * customer was trying to release.
     *
     * One signal, so the button, the label and the request can no longer mean different things.
     */
    const freezing = !isFrozen;
    const previous = card.status;

    setBusy(true);
    /*
     * Paint the new state now — including `state` and `stateLabel`, not just `status`.
     *
     * Writing only `status` left the pill reading FROZEN BY YOU over a card the screen otherwise
     * treated as active, because the pill renders `stateLabel`. An optimistic update that updates
     * half of a derived pair produces a screen contradicting itself.
     */
    /*
     * The optimistic label names the TRANSITION, not the outcome.
     *
     * It used to paint "Frozen by you" the instant the button was tapped, which claimed an
     * issuer-side outcome nobody had confirmed yet — and then the server's own reply corrected it
     * back to "Freezing…", so the badge flickered between two different assertions in under a
     * second. Painting the same label the server will send removes the flicker and removes the
     * false claim in one move.
     */
    queryClient.setQueryData<Card[]>(['cards'], (list) =>
      (list ?? []).map((c) =>
        c.cardId === cardId
          ? {
              ...c,
              status: freezing ? 'freeze_pending' : 'unfreeze_pending',
              state: freezing ? 'FROZEN_BY_CUSTOMER' : 'ACTIVE',
              stateLabel: freezing ? 'Freezing…' : 'Unfreezing…',
              canUnfreeze: true,
            }
          : c,
      ),
    );
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

    try {
      const result = await api.post<Card & { syncStatus?: string }>(
        `/api/cards/${cardId}/${freezing ? 'freeze' : 'unfreeze'}`,
        {},
      );
      await refreshCard();

      /*
       * ── WAIT FOR THE CARD NETWORK, THEN SAY ONE THING ──────────────────────
       *
       * The server answers 202 while the freeze is still being applied. This used to raise a modal
       * explaining the half-state in four paragraphs, naming a supplier, and suggesting the
       * customer delete their card. Every fact in it was true and it read like an incident report.
       *
       * A bank does not explain its internal boundaries to a cardholder. It shows the action
       * working and then shows it done. So this now WAITS: the freeze is polled for a few seconds,
       * and in the overwhelming majority of cases it settles inside that window and the customer
       * simply sees the card become Frozen — no modal at all.
       *
       * If it has not settled by the end of the window nothing is invented and nothing pops up:
       * the badge keeps reading "Freezing…" (the server's own label for that state, which is
       * honest), the card stays unusable through PulsePay, and the background refresh finishes the
       * job. Saying "Frozen" early would be the one claim on this screen that could cost money.
       */
      const settled = await waitForFreezeToSettle(freezing);
      if (!settled) {
        setMode('detail');
        return;
      }
      /*
       * Settled. One haptic, and the screen simply shows the new state.
       *
       * No dialog on success, in either direction. A confirmation modal after an action that is
       * visibly complete on the screen behind it is a tap the customer has to spend to dismiss
       * something they can already see.
       */
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setMode('detail');
    } catch (err: any) {
      // Roll back — a card that only LOOKS frozen is a false sense of safety.
      queryClient.setQueryData<Card[]>(['cards'], (list) =>
        (list ?? []).map((c) => (c.cardId === cardId ? { ...c, status: previous } : c)),
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setDialog({
        tone: 'error',
        title: freezing ? 'Card is NOT frozen' : 'Card is still frozen',
        message: `${toUserMessage(err, 'card')}\n\nYour card was not changed. Please try again, or contact support if this keeps happening.`,
      });
    } finally {
      setBusy(false);
    }
  };

  /**
   * Poll until the card network has applied the freeze, or the window closes.
   *
   * ## Why polling at all
   *
   * The freeze is applied asynchronously: the API answers 202 and the card sits in
   * `freeze_pending` until a provider event confirms it. Historically the UI reported that
   * half-state to the customer in a modal. Waiting a few seconds instead is what a bank does, and
   * it turns the common case into "tap, brief pause, card is Frozen" with nothing to dismiss.
   *
   * ## Why the window is short, and why failing it is not an error
   *
   * Nine seconds is long enough for a provider that answers in one or two, and short enough that
   * nobody is left staring at a spinner. Running out is NOT a failure — the intent is recorded
   * server-side, PulsePay already refuses the card, and the reconciler finishes the job. So this
   * returns a boolean and the caller says nothing rather than inventing an outcome.
   *
   * `refreshCard` invalidates the `cards` query, so each pass re-reads the server's own status
   * rather than trusting the optimistic value written before the request.
   */
  const waitForFreezeToSettle = async (freezing: boolean): Promise<boolean> => {
    const target = freezing ? 'frozen' : 'active';
    const pending = freezing ? 'freeze_pending' : 'unfreeze_pending';
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const list = queryClient.getQueryData<Card[]>(['cards']) ?? [];
      const current = list.find((c) => c.cardId === cardId);
      if (current && current.status !== pending) {
        // Settled — either to the state we asked for, or to something the server corrected it to.
        return current.status === target;
      }
      await new Promise((r) => setTimeout(r, 1500));
      await refreshCard();
    }
    return false;
  };

  const toggleAlerts = async () => {
    setBusy(true);
    try {
      await api.patch(`/api/cards/${cardId}/alerts`, {});
      await refreshCard();
    } catch (err: any) {
      setDialog({ tone: 'error', title: 'Could not update alerts', message: toUserMessage(err, 'card') });
    } finally {
      setBusy(false);
    }
  };

  /**
   * Set or change the CARD PIN.
   *
   * `pin` is the new card PIN; `transferPin` is the account's transaction PIN,
   * which the server requires as authorisation. Two different secrets in one
   * request — see `CardPinStep` and the note on `PinStepUp`'s `title` for why the
   * UI keeps them visibly distinct.
   */
  const submitCardPin = async (transferPin: string) => {
    setBusy(true);
    setPinError('');
    try {
      const result = await api.post<{ issuerPin?: 'SET' | 'NOT_SUPPORTED' }>(
        `/api/cards/${cardId}/pin/set`,
        { pin: newCardPin, transferPin },
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await refreshCard();
      setNewCardPin('');
      setCardPinStep('enter');
      resetPinState();
      setMode('detail');
      /*
       * Promise only what the issuer actually accepted.
       *
       * This used to say "Use this PIN for ATM, POS and online card payments" every time.
       * For a USD card that is not true: Swerv documents its PIN endpoint for NGN Verve
       * cards only, so the server replies `issuerPin: "NOT_SUPPORTED"` and the PIN governs
       * PulsePay's own checks alone. A customer told otherwise finds out at a cash machine,
       * which is the worst possible place to learn it.
       */
      /*
       * Both signals, and the card's own flag is the one the customer was already told.
       *
       * `card.issuerHoldsPin` is known before the PIN is chosen and drives the copy on the
       * entry screen; the response's `issuerPin` is what actually happened. They should agree,
       * and if either says the issuer has no PIN then it does not — so this deliberately takes
       * the pessimistic reading rather than letting a success response contradict what the
       * customer was shown a moment earlier.
       */
      const atIssuer =
        result?.issuerPin !== 'NOT_SUPPORTED' && card?.issuerHoldsPin !== false;
      setDialog({
        tone: 'success',
        title: 'Card PIN set',
        message: atIssuer
          ? 'Use this PIN for ATM, POS and online card payments. It is separate from your PulsePay transaction PIN.'
          : "This PIN secures card actions inside PulsePay. This card type doesn't use a PIN at cash machines or card terminals, so you won't be asked for it there. It is separate from your PulsePay transaction PIN.",
      });
    } catch (err: any) {
      if (handlePinFailure(err)) return;
      setPinError(toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Terminate. Irreversible at the issuer, so it takes the transaction PIN — or a
   * biometric grant scoped to "card_terminate", which the server's `DELETE
   * /api/cards/:cardId` now accepts as an alternative via `checkPinForDebit`.
   */
  const submitTerminate = async (transferPin?: string, biometricAuthorization?: string) => {
    setBusy(true);
    setPinError('');
    try {
      await api.delete(`/api/cards/${cardId}`, {
        ...(transferPin ? { transferPin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await refreshCard();
      resetPinState();
      /*
       * Navigate from the dialog's own action rather than immediately.
       *
       * The native alert was fired and then `router.replace` ran on the next line, so the
       * confirmation appeared floating over the cards list it had just navigated to.
       */
      setDialog({
        tone: 'success',
        title: 'Card terminated',
        message: 'The card was permanently cancelled and can no longer be used.',
        actions: [{ label: 'Done', onPress: () => router.replace('/(tabs)/cards') }],
      });
    } catch (err: any) {
      if (handlePinFailure(err)) return;
      setPinError(toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Card controls — now PIN-authorised, in both directions.
   *
   * ## The note that used to be here, and why it was wrong
   *
   * It read: "No PIN — and that is the server's position too. Every one of these is
   * RESTRICTIVE or trivially reversible… Making a card safer should never be harder than
   * making it riskier."
   *
   * The second sentence is a good principle and it is still honoured — by FREEZE, which
   * stays instant and ungated. But the premise was wrong: these controls are not only
   * restrictive. Raising a per-transaction limit or switching online payments back ON
   * increases what can be spent from the card with no further authorisation, which is the
   * definition of increased financial exposure even though no money moves at the time.
   *
   * Decreases are gated too, on instruction. An attacker who can quietly set a customer's
   * limits to zero has denied them their own card — harm, just not theft — and the customer
   * who needs to clamp down in a hurry has freeze, which needs nothing.
   *
   * The pending change is held while the PIN is collected, then sent WITH it. Never verified
   * client-side first: the server checks it once, as part of applying the change.
   */
  const [pendingControls, setPendingControls] = useState<Record<string, unknown> | null>(null);

  const updateControls = (patch: Record<string, unknown>) => {
    setActionError('');
    resetPinState();
    setPendingControls(patch);
    setMode('controls-pin');
  };

  const submitControls = async (pin?: string, biometricAuthorization?: string) => {
    if (!pendingControls) return;
    setBusy(true);
    setActionError('');
    setPinError('');
    try {
      await api.patch(`/api/cards/${cardId}/controls`, {
        ...pendingControls,
        ...(pin ? { pin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setPendingControls(null);
      setMode('card-controls');
      await refreshCard();
    } catch (err: any) {
      /*
       * A PIN rejection keeps the customer on the keypad with their attempt budget, rather
       * than dropping them back to the settings list with a generic failure — the same
       * handling every other PIN-gated action here already has.
       */
      if (!handlePinFailure(err)) setActionError(toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  /*
   * Merchants holding a stored credential against this card.
   *
   * Fetched from the ISSUER, not from our database, so it reflects what can
   * actually charge the card rather than what we happen to have recorded.
   */
  const merchantsQ = useQuery({
    queryKey: ['card-merchants', cardId],
    queryFn: () => api.get<MerchantToken[]>(`/api/cards/${cardId}/merchant-tokens`),
    enabled: mode === 'merchants' && !!cardId,
    staleTime: 30_000,
    retry: false,
  });

  /**
   * What this card was spent on.
   *
   * The server sends each row a finished `displayLabel` and, where it resolved one, a
   * `merchant` with logo URLs — so this screen renders a merchant name and mark
   * without parsing anything itself. See `lib/cardMerchants.ts` for why the cleaning
   * lives server-side.
   *
   * `enabled` scopes the fetch to the mode, matching every other sub-view here: a
   * customer who only wants to freeze their card should not pay for a hundred-row
   * statement they never open.
   */
  const txQ = useQuery({
    queryKey: ['card-transactions', cardId],
    queryFn: () => api.get<CardTransaction[]>(`/api/cards/${cardId}/transactions`),
    /*
     * Scoped to both modes that read it. `'transaction-detail'` builds its receipt from the row
     * already in `data` — no new endpoint — so if this were left at `mode === 'transactions'` the
     * query would be disabled the instant a receipt opened and the row could be evicted out from
     * under it.
     */
    enabled: (mode === 'transactions' || mode === 'transaction-detail') && !!cardId,
    staleTime: 30_000,
    retry: false,
  });

  const revokeMerchant = async (token: MerchantToken) => {
    setBusy(true);
    setActionError('');
    try {
      const result = await api.delete<{ merchantName: string }>(
        `/api/cards/${cardId}/merchant-tokens/${token.id}`,
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await merchantsQ.refetch();
      setDialog({
        tone: 'success',
        title: 'Access revoked',
        message: `${result?.merchantName ?? token.merchantName} can no longer charge this card.`,
      });
    } catch (err: any) {
      setActionError(toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  const balance = card ? (typeof card.balance === 'string' ? parseFloat(card.balance) : card.balance) : 0;
  const last4 = (card?.maskedNumber ?? '').replace(/\D/g, '').slice(-4) || '••••';

  /**
   * The same thing for a withdrawal, which had no equivalent — so its Continue button had no
   * `disabled` prop while funding's did.
   *
   * ## Why the unknown-minimum case returns true
   *
   * `minimumUsd` comes from the preview, and the preview is only fetched once an amount has been
   * typed. Treating "not loaded yet" as invalid would grey out the button in the ordinary case of a
   * customer who has typed a perfectly good amount a moment before the request lands — a button that
   * flickers between disabled and enabled while somebody types is worse than one that is
   * occasionally optimistic.
   *
   * So the rule is: block what we KNOW is too small, and let the server refuse what we cannot yet
   * judge. `onPress` keeps its own copy of the check for that second case.
   *
   * `meetsMinimum` is preferred over comparing against `minimumUsd` ourselves where the server has
   * supplied it — it is the same decision made once, on the side that owns the number.
   */
  const withdrawAmountAcceptable =
    Number.isFinite(withdrawAmountNum) &&
    withdrawAmountNum > 0 &&
    withdrawAmountNum <= balance &&
    withdrawPreview.data?.meetsMinimum !== false;

  /*
   * ── Card state, read off the server's derived field ────────────────────────
   *
   * Every gate below asks about STATE rather than comparing `status` to a string. The old
   * checks were `card.status === 'frozen'`, which is false for `freeze_pending` — so a card
   * mid-freeze counted as usable and offered Fund and Withdraw buttons the server would
   * refuse. Falling back to the raw status keeps a card cached before `state` existed
   * working.
   */
  const cardState = card?.state ?? null;
  const isFrozen =
    cardState === 'FROZEN_BY_CUSTOMER' ||
    cardState === 'FROZEN_BY_PULSEPAY' ||
    card?.status === 'frozen';
  const cardTransitioning =
    card?.status === 'freeze_pending' ||
    card?.status === 'unfreeze_pending' ||
    card?.status === 'termination_pending' ||
    card?.status === 'pending';
  /** Usable for money movement: not frozen, not terminated, not mid-transition. */
  const cardUsable = Boolean(card) && !isFrozen && !cardTransitioning && card?.status !== 'terminated';

  /*
   * ── `intent=fund`: open straight onto the funding form ─────────────────────
   *
   * Sent by the Cards tab's "Fund" quick action, which sits directly beneath the
   * card face in the carousel. Without it that button and "Manage" and "Freeze"
   * all landed on this screen in the identical `detail` state — three controls for
   * one outcome, which is the duplication the tab was rebuilt to remove.
   *
   * Deliberately NOT applied in `useState`'s initialiser. On the first render
   * `card` is still loading, so nothing here knows whether the card can be funded
   * — and opening the funding form for a frozen or terminated card means a
   * customer types an amount and gets a refusal for a state the screen already
   * knew about. So the intent waits for the card, and is dropped if the card
   * cannot take money. `applied` makes it a one-shot: without it, closing the form
   * back to `detail` would be immediately undone by this effect re-running.
   */
  const fundIntentApplied = useRef(false);
  /**
   * The mode an `intent` opened this screen on, if any.
   *
   * Read by `goBack` so that backing out of a mode the customer was DROPPED into leaves the screen,
   * instead of walking up a hierarchy they never came down. See the note there.
   */
  const landedMode = useRef<Mode | null>(null);
  /*
   * ── The flash this removes ─────────────────────────────────────────────────
   *
   * Applying the intent in an effect means the screen renders ONCE in `detail` before the
   * effect flips it to `fund` — so a customer who tapped "Fund" watches the detail screen
   * appear and then be replaced by the funding form, one frame later. That is the "it flashes
   * another place before it enters where I want it to go" that was reported.
   *
   * The intent still cannot be applied in `useState`'s initialiser, because usability is not
   * known until the card list loads. So instead of showing the WRONG screen while it resolves,
   * the render shows a neutral loading state until this effect has run once — see
   * `resolvingFundIntent` in the render. The customer sees a spinner, then their destination,
   * never a destination they did not ask for.
   *
   * Resolved off `cardsQ.isLoading`, not off `card`: if the card is not in the list at all the
   * effect must still resolve so the render can fall through to "Card not found." rather than
   * spin forever.
   */
  /*
   * Handles `withdraw` as well as `fund`, for the same reason and on the same terms.
   *
   * Both are now reached ONLY from the Cards tab's quick actions — the detail screen no longer
   * carries money-movement buttons of its own. So `withdraw` needs the identical treatment or the
   * quick action would land on the detail screen and leave the customer to find it themselves.
   *
   * A withdrawal additionally needs a balance: opening the form for an empty card means typing an
   * amount to be refused for something the screen already knew.
   */
  const moneyIntent = intent === 'fund' || intent === 'withdraw' ? intent : null;
  /*
   * The management rows on the Cards tab arrive the same way, and are NOT gated on usability.
   *
   * Reading your limits or your transaction history is something you can do on a frozen or empty
   * card — refusing those would be inventing a restriction the server does not have. Only moving
   * money needs the card to be usable.
   */
  const viewIntent = ((): Mode | null => {
    switch (intent) {
      case 'transactions':
      case 'card-controls':
      case 'settings':
        return intent;
      /*
       * `reveal` maps to the PIN gate, not to a revealed state. The whole point of the row is that
       * seeing the number costs a PIN or a biometric — arriving already revealed would be a way to
       * skip that, from a deep link.
       */
      case 'reveal':
        return 'reveal-pin';
      default:
        return null;
    }
  })();
  const [resolvingFundIntent, setResolvingFundIntent] = useState(
    moneyIntent !== null || viewIntent !== null,
  );
  useEffect(() => {
    if (fundIntentApplied.current) return;
    if (moneyIntent === null && viewIntent === null) return;
    if (cardsQ.isLoading) return;
    fundIntentApplied.current = true;
    if (viewIntent && card) {
      setMode(viewIntent);
      landedMode.current = viewIntent;
    } else if (moneyIntent && card && cardUsable && (moneyIntent === 'fund' || balance > 0)) {
      setMode(moneyIntent);
      landedMode.current = moneyIntent;
    }
    setResolvingFundIntent(false);
  }, [moneyIntent, viewIntent, cardsQ.isLoading, card, cardUsable, balance]);

  /** Badge colours per state. Warning for a block, muted for an end state. */
  const stateTone = (() => {
    switch (cardState ?? (card?.status === 'active' ? 'ACTIVE' : null)) {
      case 'ACTIVE':
        return { surface: `${colors.success}1F`, fg: colors.success };
      case 'MAINTENANCE_DUE':
      case 'FROZEN_BY_CUSTOMER':
      case 'FROZEN_BY_PULSEPAY':
        return { surface: `${colors.warning}1F`, fg: colors.warning };
      default:
        return { surface: colors.muted, fg: colors.mutedForeground };
    }
  })();

  const HEADER_TITLES: Record<Mode, string> = {
    detail: 'Cards',
    fund: 'Fund Card',
    'fund-pin': 'Fund Card',
    withdraw: 'Withdraw to Wallet',
    'withdraw-pin': 'Withdraw to Wallet',
    'controls-pin': 'Card Controls',
    'reveal-pin': 'Card Details',
    settings: 'Card Settings',
    'card-pin': 'Card PIN',
    'card-controls': 'Card Controls',
    merchants: 'Connected Subscriptions',
    transactions: card
      ? `PulsePay ${card.currency.trim().toUpperCase()} •••• ${last4} Transactions`
      : 'Transactions',
    'transaction-detail': 'Transaction',
    'terminate-pin': 'Terminate Card',
  };
  const headerTitle = HEADER_TITLES[mode];

  /**
   * True while a `PinStepUp` is on screen, so the ScrollView can hand it the whole viewport.
   *
   * Derived from the mode rather than tracked in its own state: every PIN mode is named `*-pin`
   * except the card-PIN flow, whose LAST step authorises with the transaction PIN while its earlier
   * steps are a `PinPad` choosing a new POS PIN. A separate boolean would be one more thing to keep
   * in sync with `setMode`, and forgetting it would silently restore the old top-aligned layout on
   * one screen — which is precisely how this defect survived five fixes.
   *
   * The card-PIN CHOOSING steps are deliberately excluded, and the reason has changed. It used to
   * be that they were a form field rather than an authorisation — the customer picking a secret, not
   * approving a debit — which was also the argument for `PinPad` raising the OS keyboard there. That
   * argument is gone: `PinPad` now draws the same keypad as every other prompt, on the instruction
   * *"use the keyboard thats on transfer the normal key"*.
   *
   * What remains is a layout distinction. The anchored, bottom-sheet presentation belongs to the
   * step that AUTHORISES, which is a modal moment with nothing else to do on the screen. The
   * choosing steps sit in the normal scrollable page alongside the line explaining which of the two
   * PINs is being set, and the ScrollView is what keeps the now much taller keypad reachable.
   */
  const isPinStep =
    mode.endsWith('-pin') && !(mode === 'card-pin' && cardPinStep !== 'authorise');

  /** Abandon the card-PIN flow outright, discarding the chosen PIN. */
  const discardCardPin = () => {
    setNewCardPin('');
    setCardPinStep('enter');
    setCardPinError('');
    setCardPinWarning('');
    setMode('settings');
  };

  const goBack = () => {
    setActionError('');
    resetPinState();
    if (mode === 'fund-pin') { setMode('fund'); return; }
    if (mode === 'withdraw-pin') { setMode('withdraw'); return; }
    // Backing out abandons the pending change, so a half-authorised control cannot linger.
    if (mode === 'controls-pin') { setPendingControls(null); setMode('card-controls'); return; }
    if (mode === 'detail') { router.back(); return; }
    /*
     * ── Back goes where the customer CAME from ────────────────────────────────
     *
     * The reported bug: back landed somewhere they had never been.
     *
     * The fall-throughs below walk this screen's own hierarchy — `card-controls` returns to
     * `settings`, everything else to `detail`. That is right for somebody who arrived through those
     * screens. It is wrong for somebody who arrived from the Cards tab, because the tab now opens
     * these modes DIRECTLY through `intent`: tap "Card Transaction History" and back dropped you on
     * the card detail screen, tap "Card Details & Limits" and back dropped you on Card Settings —
     * two places that were never on the customer's path.
     *
     * `landedMode` records the mode the intent opened. While that is still the mode on screen, back
     * leaves the route entirely, which returns to the tab that pushed it. Going deeper clears the
     * match, so `card-controls` → `merchants` → back still returns to `card-controls` rather than
     * abandoning the screen.
     */
    if (landedMode.current && mode === landedMode.current) { router.back(); return; }
    /*
     * The card-PIN flow steps BACKWARDS through its own stages rather than
     * abandoning the whole thing, so a mistyped confirmation does not throw away
     * the PIN the customer already chose.
     */
    if (mode === 'card-pin' && cardPinStep === 'authorise') { setCardPinStep('confirm'); setCardPinError(''); return; }
    if (mode === 'card-pin' && cardPinStep === 'confirm') { setCardPinStep('enter'); setCardPinError(''); return; }
    if (mode === 'card-pin') {
      /*
       * Leaving the flow from the first step throws the chosen PIN away, and it was
       * doing so in silence.
       *
       * Reported as "I can set a PIN and press the back arrow to cancel it". Nothing
       * was ever written server-side — the request only goes out after the transaction
       * PIN authorises it — so no data was corrupted. The problem is that the customer
       * could not tell: they had typed a PIN twice, tapped back, and were returned to a
       * settings row that (because of the `cardPinHash` bug fixed alongside this) still
       * said "Set a PIN to authorise card payments". Indistinguishable from a save that
       * silently failed.
       *
       * So an abandonment with digits entered is now confirmed out loud. With nothing
       * entered there is nothing to lose, and a confirmation would just be in the way.
       */
      if (newCardPin.length > 0) {
        setDialog({
          tone: 'warning',
          title: 'Discard this card PIN?',
          message:
            "You have not finished setting it, so your card PIN will not change. You'll need to start again.",
          actions: [
            { label: 'Keep editing', quiet: true },
            { label: 'Discard', destructive: true, onPress: discardCardPin },
          ],
        });
        return;
      }
      discardCardPin();
      return;
    }
    /*
     * A receipt returns to the list it was opened from, not to the card.
     *
     * Explicit rather than left to the fall-through below, which lands on `'detail'` — that would
     * throw away the customer's scroll position in a hundred-row list every time they looked at
     * one charge.
     */
    if (mode === 'transaction-detail') { setSelectedTxId(null); setMode('transactions'); return; }
    // The rest are reached from Card Settings, so that is where back goes.
    if (mode === 'card-controls' || mode === 'merchants' || mode === 'terminate-pin') {
      setMode('settings');
      return;
    }
    setMode('detail');
  };

  /*
   * Route the Android hardware back button through `goBack` as well.
   *
   * This screen is registered `presentation: 'modal'` with gestures enabled, and
   * nothing in the app intercepted hardware back — so pressing it from ANY sub-mode
   * popped the entire route. A customer three steps into setting a card PIN, or on
   * the funding PIN pad, lost the whole screen in one press and landed back on the
   * card list with no explanation. The header arrow behaved correctly; the system
   * button did something completely different.
   *
   * Returning true means "handled, do not pop". Only `mode === 'detail'` is allowed
   * to fall through to the default, because there back genuinely means leave.
   */
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (mode === 'detail') return false;
      goBack();
      return true;
    });
    return () => sub.remove();
    // `goBack` closes over `mode`, `cardPinStep` and `newCardPin`, so the listener
    // must be re-registered when any of them change or it will act on stale state.
  }, [mode, cardPinStep, newCardPin]);

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 12, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={goBack} style={styles.back} hitSlop={10}>
          <Feather name={mode === 'detail' ? 'x' : 'arrow-left'} size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text
          style={[
            styles.headerTitle,
            { color: colors.foreground },
            mode === 'transactions' && styles.transactionHeaderTitle,
          ]}
        >
          {headerTitle}
        </Text>
        <View style={{ width: 32 }} />
      </View>

      {/*
        ── PIN STEPS GET THE WHOLE SCREEN ────────────────────────────────────────
        
        `PinStepUp` is a bottom-anchored sheet — the one a transfer asks in — and it anchors itself
        with `flexGrow` on the space above the panel. That needs a parent with real height. A
        ScrollView's content container has none: it collapses to the height of its children, so the
        panel would sit directly under the summary in the middle of the screen, which is exactly the
        old top-aligned layout the customer has now reported six times.
        
        `flexGrow: 1` on the content container gives the sheet the viewport to push against, and the
        page padding is dropped so the panel reaches both edges the way `CheckoutSheet` does — its
        own `paddingHorizontal: 20` supplies the inset, and 20 of page padding on top of that would
        inset the panel from the screen edges and give away that it is not a real sheet.
        
        `paddingBottom` goes to 0 for the same reason: the panel reserves its own bottom clearance
        from `useScreenLayout`, and adding the page's `insets.bottom + 32` underneath would lift the
        keypad off the floor by an inch.
      */}
      <ScrollView
        contentContainerStyle={[
          styles.content,
          { paddingBottom: insets.bottom + 32 },
          isPinStep && styles.pinStepContent,
        ]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {cardsQ.isLoading || resolvingFundIntent ? (
          /*
           * The spinner also covers the `intent=fund` resolution window, so the funding
           * shortcut never renders the detail screen first. See `resolvingFundIntent`.
           */
          <ActivityIndicator color={colors.primary} style={{ marginTop: 40 }} />
        ) : !card ? (
          <Text style={[styles.notFound, { color: colors.mutedForeground }]}>Card not found.</Text>
        ) : (
          <>
            {/* ── DETAIL ── */}
            {mode === 'detail' && (
              <>
                <CardItem card={card} reveal={reveal} />

                {/*
                  Reveal / hide. Hiding DISCARDS the credentials rather than parking
                  them in state, so re-showing goes back through the PIN-gated
                  endpoint. Otherwise one authorisation reveals the card for the
                  rest of the session.
                */}
                <TouchableOpacity
                  style={styles.revealToggle}
                  onPress={() => {
                    if (reveal) { setReveal(null); return; }
                    resetPinState();
                    setMode('reveal-pin');
                  }}
                  accessibilityRole="button"
                >
                  <Feather name={reveal ? 'eye-off' : 'eye'} size={16} color={colors.mutedForeground} />
                  <Text style={[styles.revealToggleText, { color: colors.mutedForeground }]}>
                    {reveal ? 'Hide Card Details' : 'View Card Details'}
                  </Text>
                </TouchableOpacity>

                {reveal && (
                  <View style={[styles.revealCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                    <RevealRow
                      label="Card Number"
                      value={groupPan(reveal.fullCardNumber)}
                      copyValue={reveal.fullCardNumber}
                      copyable
                    />
                    <RevealRow label="CVV" value={reveal.cvv} copyable={!!reveal.cvv} />
                    <RevealRow
                      label="Expiry"
                      value={`${reveal.expiryMonth}/${String(reveal.expiryYear).slice(-2)}`}
                    />
                    {/*
                      The US billing address we hold for the dollar card programme — not the
                      customer's own address. Shown because a foreign checkout AVS-checks it:
                      entering a home address instead is a decline. The postal code gets its
                      own row because many sites (Apple, Google, Netflix) ask for the ZIP
                      alone.
                      
                      Naira cards never reach this branch any more: the reveal route now
                      withholds the address for NGN, so presence is still the only condition
                      the client needs. A domestic card meets no AVS check, and the note below
                      was telling Verve holders their payments would fail without an address
                      in Wyoming.
                    */}
                    {/*
                      ── Why the address is a block and not a RevealRow ──────────────────
                      
                      `RevealRow` right-aligns its value and lets it wrap. That is right for a PAN or
                      a reference, and wrong for an address: "1603 Capitol Avenue, Cheyenne, Wyoming,
                      82001, US" broke into three ragged right-aligned lines, which is the scattered
                      layout that was reported and the reason it was taken off the naira card.
                      
                      It is NOT removed here, because a dollar card needs it. A foreign checkout
                      AVS-checks this address and declines when it does not match, and this screen is
                      the only place the customer can find it — so deleting it would leave them
                      unable to complete a payment with no way to discover why. The layout was the
                      complaint; the layout is what changed.
                    */}
                    {reveal.billingAddress && (
                      <>
                        <RevealRow
                          label="Billing Address"
                          value={reveal.billingAddressLine}
                          copyValue={reveal.billingAddressLine}
                          copyable
                          stacked
                        />
                        <RevealRow
                          label="Postal Code (ZIP)"
                          value={reveal.billingAddress.postalCode}
                          copyable
                        />
                      </>
                    )}
                    {reveal.cvvAvailable === false && (
                      <Text style={[styles.revealNote, { color: colors.mutedForeground }]}>
                        No CVV is available for this card. Contact support if you need it for a
                        payment.
                      </Text>
                    )}
                    {reveal.billingAddress && (
                      <Text style={[styles.revealNote, { color: colors.mutedForeground }]}>
                        When a website asks for a billing address, use the address above — not your
                        home address. This is the billing address we hold for your dollar cards, and
                        foreign payments are declined when the address does not match.
                      </Text>
                    )}
                  </View>
                )}

                {/*
                  ── Add to Apple Pay / Google Pay ──────────────────────────────────
                  MANUAL provisioning, deliberately. The issuer exposes no in-app provisioning
                  payload (no VTS/MDES OPC endpoint), so there is no one-tap "Add to Wallet" button to
                  build — this GUIDES the customer through adding the card by hand and points them at
                  the reveal above for the details they need to type.

                  Shown only when `walletProvisioningOn`, which folds in both halves of the gate: the
                  card is USD (the only network-tokenised, wallet-eligible product per the issuer) AND
                  the `wallet_provisioning_enabled` control is on. The control stays off until a real
                  card is confirmed to tokenise on a handset, so this renders for nobody until then.

                  The verification step names EMAIL on purpose: the activation OTP is delivered to the
                  customer's registered email (the issuer's fallback), because PulsePay does not
                  forward it — the contactless-activation code is never stored, logged or forwarded.
                */}
                {walletProvisioningOn && (
                  <View style={[styles.revealCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <View style={{ width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: `${colors.primary}1F` }}>
                        <Feather name="smartphone" size={17} color={colors.primary} />
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: '600' }}>Add to {payName}</Text>
                        <Text style={{ color: colors.mutedForeground, fontSize: 13, marginTop: 2 }}>
                          Add this card to {walletName} to tap and pay in stores.
                        </Text>
                      </View>
                    </View>

                    <TouchableOpacity
                      style={[styles.revealToggle, { marginTop: 12 }]}
                      onPress={() => setShowWalletSteps((v) => !v)}
                      accessibilityRole="button"
                    >
                      <Feather name={showWalletSteps ? 'chevron-up' : 'chevron-down'} size={16} color={colors.primary} />
                      <Text style={[styles.revealToggleText, { color: colors.primary }]}>
                        {showWalletSteps ? 'Hide steps' : `How to add it to ${walletName}`}
                      </Text>
                    </TouchableOpacity>

                    {showWalletSteps && (
                      <View style={{ gap: 10, marginTop: 4 }}>
                        {[
                          `Open the ${walletName} app on this phone and tap the + button to add a card.`,
                          'Choose Debit or Credit Card, then enter your card number, expiry and CVV. Tap View Card Details above to see and copy them.',
                          'If it asks for a billing ZIP or postal code, use the one shown in your card details above.',
                          'When asked to verify the card, enter the code sent to your registered email.',
                        ].map((stepText, i) => (
                          <View key={i} style={{ flexDirection: 'row', gap: 10 }}>
                            <View style={{ width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', backgroundColor: `${colors.primary}1F`, marginTop: 1 }}>
                              <Text style={{ color: colors.primary, fontSize: 12, fontWeight: '700' }}>{i + 1}</Text>
                            </View>
                            <Text style={{ flex: 1, color: colors.foreground, fontSize: 13, lineHeight: 19 }}>{stepText}</Text>
                          </View>
                        ))}
                        <Text style={[styles.revealNote, { color: colors.mutedForeground }]}>
                          Your card details are shown only after you confirm your PIN, and are never stored on this phone.
                        </Text>
                      </View>
                    )}
                  </View>
                )}

                {/* Balance */}
                <View style={[styles.balanceCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                  <View>
                    <Text style={[styles.balanceLabel, { color: colors.mutedForeground }]}>Card Balance</Text>
                    <Text style={[styles.balanceValue, { color: colors.foreground }]}>
                      {formatCardAmount(balance, card.currency)}
                    </Text>
                  </View>
                  {/*
                    The badge reads the SERVER's derived state, not the raw status.
                    `card.status.toUpperCase()` showed customers the literal string
                    `FREEZE_PENDING`, and could not tell a freeze they applied themselves
                    apart from one PulsePay imposed. `stateLabel` is one wording shared with
                    web; the fallback covers a card cached from before the field existed.
                  */}
                  <View
                    style={[styles.statusPill, { backgroundColor: stateTone.surface }]}
                  >
                    <Text style={[styles.statusText, { color: stateTone.fg }]}>
                      {(card.stateLabel ?? card.status.replace(/_/g, ' ')).toUpperCase()}
                    </Text>
                  </View>
                </View>

                {/*
                  Why the card is frozen, and what clears it — BEFORE the customer taps
                  anything. The server already computes this text; the only previous way to
                  see it was to tap Unfreeze and read the 403, which reads like a fault
                  rather than a policy.
                */}
                {card.freezeMessage ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.warning}14`, borderRadius: 14 }]}>
                    <Feather name="alert-circle" size={15} color={colors.warning} />
                    <Text style={[styles.noticeText, { color: colors.warning }]}>{card.freezeMessage}</Text>
                  </View>
                ) : null}

                {actionError ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
                    <Feather name="alert-circle" size={15} color={colors.destructive} />
                    <Text style={[styles.noticeText, { color: colors.destructive }]}>{actionError}</Text>
                  </View>
                ) : null}

                {card.status !== 'terminated' && (
                  <>
                    {/*
                      ── Fund and Withdraw are NOT on this screen ────────────────────────
                      
                      This screen is what a customer opens to READ their card — the number, the CVV,
                      the expiry, the billing address for a foreign checkout. Putting money movement
                      directly under the revealed PAN made the one screen that exists to be read
                      aloud into the screen that also moves money, for both currencies.
                      
                      Both actions live on the Cards tab's quick actions instead, which is where
                      "New Card" and "Freeze" already are, and both arrive back here through
                      `intent` — so the flows themselves are untouched and nothing is stranded on a
                      card. `intent=withdraw` was added alongside `intent=fund` for exactly that:
                      removing the button without an entry point would have left money on a card
                      with no way to take it off.
                    */}

                    {/*
                      Only offer Unfreeze when the customer can actually lift it.

                      `canUnfreeze` is false for a PulsePay or issuer freeze — unpaid fees,
                      repeated declines, suspected fraud. Offering the button anyway meant
                      tapping it, waiting, and getting a 403; the reason is now shown above
                      instead. A card mid-transition is left alone rather than being asked
                      to change state again.
                    */}
                    {/*
                      ── A card mid-transition still gets a control ──────────────────

                      This was `cardTransitioning ? null : …`, which removed BOTH buttons for a card
                      in `freeze_pending` / `unfreeze_pending` — and `cardStateOf` reports both of
                      those as FROZEN_BY_CUSTOMER, so the customer was looking at a card labelled
                      "Frozen by you" with nothing on the screen to unfreeze it. That is the reported
                      dead end, and it lasted as long as the issuer retry backoff, which grows into
                      hours.

                      Leaving them alone was the right instinct for a transition that resolves in
                      seconds. It is the wrong answer for one that has been stuck since yesterday, so
                      the button stays, labelled for the direction that is still wanted, and says
                      what it is doing. Re-issuing is safe: the operation is idempotent at the
                      issuer, and the server now recognises "already frozen"/"already unfrozen" as
                      settled rather than failed.
                    */}
                    {isFrozen && !(card.canUnfreeze ?? true) ? null : (
                      <Button
                        title={
                          cardTransitioning
                            ? card.status === 'unfreeze_pending'
                              ? 'Retry unfreeze'
                              : card.status === 'freeze_pending'
                                ? 'Retry freeze'
                                : isFrozen
                                  ? 'Unfreeze Card'
                                  : 'Freeze Card'
                            : isFrozen
                              ? 'Unfreeze Card'
                              : 'Freeze Card'
                        }
                        variant="secondary"
                        loading={busy}
                        disabled={card.status === 'termination_pending' || card.status === 'pending'}
                        icon={<Feather name="pause-circle" size={15} color={colors.foreground} />}
                        onPress={confirmFreeze}
                      />
                    )}

                    {/*
                      Transactions sits HERE, next to the primary actions, and not in
                      Card Settings.

                      "What did I spend this on?" is the most common question a card
                      screen has to answer, and until now the app could not answer it at
                      all — the endpoint existed and only the web dashboard called it.
                      Filing it under Settings would put the most-wanted screen behind
                      the least-visited one.
                    */}
                    <TouchableOpacity
                      style={styles.settingsLink}
                      onPress={() => { setActionError(''); setMode('transactions'); }}
                      accessibilityRole="button"
                      accessibilityLabel="Card transactions"
                    >
                      <Feather name="list" size={15} color={colors.mutedForeground} />
                      <Text style={[styles.settingsLinkText, { color: colors.mutedForeground }]}>
                        Transactions
                      </Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                      style={styles.settingsLink}
                      onPress={() => setMode('settings')}
                      accessibilityRole="button"
                    >
                      <Feather name="settings" size={15} color={colors.mutedForeground} />
                      <Text style={[styles.settingsLinkText, { color: colors.mutedForeground }]}>
                        Card Settings
                      </Text>
                    </TouchableOpacity>
                  </>
                )}
              </>
            )}

            {/* ── FUND: amount ── */}
            {mode === 'fund' && (
              <>
                <Text style={[styles.h2, { color: colors.foreground }]}>Fund Card</Text>
                <Text style={[styles.subtle, { color: colors.mutedForeground }]}>•••• {last4}</Text>

                {/*
                  The shared amount field. See components/CurrencyInput.tsx.

                  What was here: a `FormInput` with `t.replace(/[^0-9.]/g, '')`. Two problems on a
                  screen that moves money onto a card:

                    · No grouping. The customer typed `20000` and read `20000`, while the balance
                      immediately above it read "₦20,000.00". Same number, two formats, one screen
                      — and `20000` differs from `200000` by one character in the middle of a run
                      of zeros, which is exactly where the eye does not count.
                    · `[^0-9.]` keeps EVERY dot, so "1.2.3" survived the field and `parseFloat`
                      quietly read it as 1.2. `sanitiseAmountInput` allows at most one.
                */}
                <View style={styles.field}>
                  <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>Amount</Text>
                  <CurrencyInput
                    placeholder="e.g. 5,000"
                    value={fundAmount}
                    onChangeValue={(v) => { setFundAmount(v); setActionError(''); }}
                    testID="card-fund-amount"
                  />
                </View>

                {/* Quick amounts, as on web. */}
                <View style={styles.chips}>
                  {[2000, 5000, 10000, 20000].map((amt) => (
                    <TouchableOpacity
                      key={amt}
                      style={[styles.chip, { borderColor: colors.border, backgroundColor: colors.card, borderRadius: 12 }]}
                      onPress={() => { setFundAmount(String(amt)); setActionError(''); }}
                      accessibilityRole="button"
                    >
                      <Text style={[styles.chipText, { color: colors.foreground }]}>
                        ₦{(amt / 1000).toFixed(0)}k
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>

                {/* FX preview — USD only, because only USD has a rate to disagree about. */}
                {isUsd && (
                  <View style={[styles.fxCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 14 }]}>
                    {fxQ.isLoading ? (
                      <View style={styles.fxRow}>
                        <ActivityIndicator size="small" color={colors.mutedForeground} />
                        <Text style={[styles.fxMuted, { color: colors.mutedForeground }]}>
                          Fetching today's rate…
                        </Text>
                      </View>
                    ) : fxQ.isError || !fxQ.data ? (
                      // Never guess a rate on the client.
                      <Text style={[styles.fxError, { color: colors.destructive }]}>
                        Could not load the exchange rate. Please try again in a moment.
                      </Text>
                    ) : !fxQ.data.isActive ? (
                      <Text style={[styles.fxError, { color: colors.destructive }]}>
                        USD funding is temporarily unavailable.
                      </Text>
                    ) : (
                      <>
                        <View style={styles.fxLine}>
                          <Text style={[styles.fxMuted, { color: colors.mutedForeground }]}>Rate</Text>
                          <Text style={[styles.fxValue, { color: colors.foreground }]}>
                            ₦{fxQ.data.effectiveRate.toLocaleString('en-NG', { maximumFractionDigits: 2 })} / $1
                          </Text>
                        </View>
                        <View style={[styles.fxDivider, { backgroundColor: colors.border }]} />
                        <View style={styles.fxLine}>
                          <Text style={[styles.fxMuted, { color: colors.mutedForeground }]}>You'll receive</Text>
                          <Text style={[styles.fxReceive, { color: colors.foreground }]}>
                            {fundPreview ? `$${fundPreview.amountUsd.toFixed(2)}` : '$0.00'}
                          </Text>
                        </View>
                        {fxQ.data.spreadIncluded && (
                          <Text style={[styles.fxNote, { color: colors.mutedForeground }]}>
                            Rate includes FX spread
                          </Text>
                        )}
                        {fundPreview?.belowMin && fxQ.data.minFundNgn !== null && (
                          <Text style={[styles.fxError, { color: colors.destructive }]}>
                            Minimum is ₦{fxQ.data.minFundNgn.toLocaleString('en-NG')}
                          </Text>
                        )}
                        {fundPreview?.aboveMax && fxQ.data.maxFundNgn !== null && (
                          <Text style={[styles.fxError, { color: colors.destructive }]}>
                            Maximum is ₦{fxQ.data.maxFundNgn.toLocaleString('en-NG')}
                          </Text>
                        )}
                        {fundPreview?.tooSmall && (
                          <Text style={[styles.fxError, { color: colors.destructive }]}>
                            That's less than $0.01 at today's rate.
                          </Text>
                        )}
                      </>
                    )}
                  </View>
                )}

                {actionError ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
                    <Feather name="alert-circle" size={15} color={colors.destructive} />
                    <Text style={[styles.noticeText, { color: colors.destructive }]}>{actionError}</Text>
                  </View>
                ) : null}

                {/*
                  Continue to the PIN step ONLY once the amount and the rate are
                  valid. The PIN used to be collectable before any of this, which is
                  how an amount mistake turned into what looked like a PIN error and
                  spent a real attempt against the 24-hour lockout.
                */}
                <Button
                  title={
                    isUsd && fundPreview?.acceptable
                      ? `Continue — $${fundPreview.amountUsd.toFixed(2)}`
                      : 'Continue'
                  }
                  size="lg"
                  disabled={!fundAmountValid}
                  onPress={() => { resetPinState(); setMode('fund-pin'); }}
                />
              </>
            )}

            {/* ── FUND: PIN ── */}
            {mode === 'fund-pin' && (
              <PinStepUp
                summary={
                  isUsd && fundPreview
                    ? `Fund your card with ₦${fundNgn.toLocaleString('en-NG')} — $${fundPreview.amountUsd.toFixed(2)} at ₦${fxQ.data?.effectiveRate.toFixed(2)}/$1.`
                    : `Fund your card with ₦${fundNgn.toLocaleString('en-NG')}.`
                }
                onComplete={(pin) => submitFund(pin)}
                onBack={goBack}
                biometricScope="card_fund"
                onBiometricAuthorized={(nonce) => submitFund(undefined, nonce)}
                error={pinError}
                loading={busy}
                attemptsLeft={attemptsLeft}
              />
            )}

            {/* ── REVEAL: PIN ── */}
            {mode === 'reveal-pin' && (
              <PinStepUp
                summary={`Show the full number, expiry and CVV for your card ending ${last4}.`}
                note="Your card details are shown once and are not stored on this device."
                onComplete={(pin) => submitReveal(pin)}
                onBack={goBack}
                biometricScope="card_reveal"
                onBiometricAuthorized={(nonce) => submitReveal(undefined, nonce)}
                error={pinError}
                loading={busy}
                attemptsLeft={attemptsLeft}
              />
            )}

            {/* ── WITHDRAW ── */}
            {mode === 'withdraw' && (
              <>
                <Text style={[styles.h2, { color: colors.foreground }]}>Withdraw to Wallet</Text>
                <Text style={[styles.subtle, { color: colors.mutedForeground }]}>
                  Available: {formatCardAmount(balance, card.currency)}
                </Text>

                {/*
                  `currency` is passed through, so a USD card gets a `$` prefix and NO words
                  preview — `amountToWords` spells naira, and "Twenty thousand naira" under a
                  field holding dollars is a confident wrong answer about what is leaving.
                  Grouping and the single-dot sanitiser still apply in both currencies.
                */}
                <View style={styles.field}>
                  <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>
                    {isUsd ? 'Amount ($)' : 'Amount (₦)'}
                  </Text>
                  <CurrencyInput
                    placeholder="0.00"
                    value={withdrawAmount}
                    onChangeValue={(v) => { setWithdrawAmount(v); setActionError(''); }}
                    currency={isUsd ? 'USD' : 'NGN'}
                    testID="card-withdraw-amount"
                  />
                </View>

                {/*
                  The real quote, from the server.

                  This used to read "Converted to ₦ at the current spot rate" — no rate, no
                  fee, no naira figure. A customer committed a dollar amount with no idea
                  what they would receive, and the withdrawal deducts a conversion fee from
                  the proceeds, so "spot rate" was not even the right description.

                  Quoted by the SERVER rather than computed here (unlike the funding
                  preview, which mirrors the arithmetic): the withdrawal locks its quote
                  onto the withdrawal row, so the server's figure is the one the customer is
                  actually paid. A second calculation here could only ever disagree with it.
                */}
                {isUsd && withdrawPreview.data?.conversion ? (
                  <View
                    style={[
                      styles.fxCard,
                      { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 14 },
                    ]}
                    testID="withdraw-fx-preview"
                  >
                    <View style={styles.fxLine}>
                      <Text style={[styles.fxMuted, { color: colors.mutedForeground }]}>Rate</Text>
                      <Text style={[styles.fxValue, { color: colors.foreground }]}>
                        ₦{withdrawPreview.data.conversion.baseRate.toLocaleString('en-NG')}/$
                      </Text>
                    </View>
                    <View style={styles.fxLine}>
                      <Text style={[styles.fxMuted, { color: colors.mutedForeground }]}>Conversion fee</Text>
                      <Text style={[styles.fxValue, { color: colors.foreground }]}>
                        −{formatCardAmount(withdrawPreview.data.conversion.feeNgn, 'NGN')}
                      </Text>
                    </View>
                    <View style={[styles.fxDivider, { backgroundColor: colors.border }]} />
                    <View style={styles.fxLine}>
                      <Text style={[styles.fxMuted, { color: colors.mutedForeground }]}>You'll receive</Text>
                      <Text style={[styles.fxReceive, { color: colors.foreground }]}>
                        {formatCardAmount(withdrawPreview.data.conversion.amountNgn, 'NGN')}
                      </Text>
                    </View>
                  </View>
                ) : isUsd ? (
                  <Text style={[styles.fxNote, { color: colors.mutedForeground }]}>
                    Enter an amount to see what you'll receive in naira.
                  </Text>
                ) : null}

                {/*
                  The issuer's minimum, stated on the form rather than discovered on submit.

                  Shown as soon as the typed amount is under it, and separately from the balance
                  check, because they are different problems: a customer holding $0.70 cannot
                  withdraw at all until they top the card up, and telling them "insufficient
                  balance" would send them looking for the wrong fix.
                */}
                {isUsd &&
                withdrawPreview.data?.minimumUsd != null &&
                withdrawPreview.data?.meetsMinimum === false ? (
                  <View
                    style={[styles.notice, { backgroundColor: `${colors.warning}14`, borderRadius: 14 }]}
                    testID="withdraw-below-minimum"
                  >
                    <Feather name="info" size={15} color={colors.warning} />
                    <Text style={[styles.noticeText, { color: colors.warning }]}>
                      The smallest amount you can move off a card is $
                      {withdrawPreview.data.minimumUsd.toFixed(2)}
                      {balance < withdrawPreview.data.minimumUsd
                        ? `, and this card holds ${formatCardAmount(balance, 'USD')}. Add funds first.`
                        : '.'}
                    </Text>
                  </View>
                ) : null}

                {/*
                  A withdrawal already settling means this one will be refused with a 409.
                  Saying so up front beats letting the customer fill the form and submit it.
                */}
                {withdrawPreview.data?.withdrawalPending ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.warning}14`, borderRadius: 14 }]}>
                    <Feather name="clock" size={15} color={colors.warning} />
                    <Text style={[styles.noticeText, { color: colors.warning }]}>
                      A withdrawal from this card is still being confirmed. You can start another once it completes.
                    </Text>
                  </View>
                ) : null}

                {/*
                  ── AND NOW IT DOES ASK FOR A PIN ──────────────────────────────────
                  The note that used to sit here said the opposite: no PIN, because the
                  money returns to the customer's own wallet and the server did not gate
                  the route, so a prompt would have been a check nothing verified. Both
                  halves of that were true at the time.

                  The server gates it now — `requirePinForDebit(getUserId,
                  "card_withdraw")` — so the prompt is real. A card withdrawal is a money
                  movement with an FX leg and a fee, and on this codebase it is the action
                  that produced reversal debt when an issuer clawed it back; "it only goes
                  to their own wallet" was never the whole story.
                */}
                <Text style={[styles.fxNote, { color: colors.mutedForeground }]}>
                  This moves money from your card back to your PulsePay wallet.
                </Text>

                {actionError ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
                    <Feather name="alert-circle" size={15} color={colors.destructive} />
                    <Text style={[styles.noticeText, { color: colors.destructive }]}>{actionError}</Text>
                  </View>
                ) : null}

                {/*
                  Continue, not Withdraw. The button no longer moves money — it takes the
                  customer to the PIN, which is what authorises the withdrawal. Naming it
                  "Withdraw to Wallet" while it opens a PIN step would misstate what the
                  tap does, on the one screen where that matters.
                */}
                <Button
                  title="Continue"
                  variant="outline"
                  size="lg"
                  /*
                   * ── DISABLED, not merely refused on tap ───────────────────────────────────
                   *
                   * This had no `disabled` prop at all. The minimum was enforced inside `onPress`,
                   * so with $0.50 entered the screen showed a red "the smallest amount you can move
                   * off a card is $1.00" AND a fully lit Continue button directly beneath it. The
                   * customer taps a live-looking button and the same error re-appears; nothing about
                   * the screen says which control is the one that is stuck.
                   *
                   * Reported as "I try to withdraw from my card to my wallet and it didn't go
                   * through", with a screenshot of exactly that state.
                   *
                   * The `onPress` guards below are KEPT rather than replaced. They are the last line
                   * for the case this expression cannot cover: if the preview has not loaded there is
                   * no `minimumUsd` to compare against, so the button stays enabled and the server's
                   * refusal is the backstop. Two checks, one visible and one authoritative.
                   */
                  disabled={!withdrawAmountAcceptable}
                  onPress={() => {
                    const amount = parseFloat(withdrawAmount);
                    if (!Number.isFinite(amount) || amount <= 0) {
                      setActionError('Enter a valid amount.');
                      return;
                    }
                    /*
                     * The floor, checked before the PIN rather than after it.
                     *
                     * Anything under $1 is refused off a card. Two live $0.50 attempts came back
                     * "minimum withdrawal amount is 1 USD" — the reported "withdrawing from your
                     * card is not working". The form accepted the amount, took the PIN, and only
                     * then met a relayed provider error.
                     *
                     * Stopping here means the customer is not asked to authorise something that
                     * cannot happen — and does not spend one of four PIN attempts on it. The
                     * minimum comes from the server's preview, so there is one source for the
                     * number; the literal is only the fallback for a preview that has not loaded.
                     */
                    const minimum = withdrawPreview.data?.minimumUsd ?? null;
                    if (isUsd && minimum !== null && amount < minimum) {
                      setActionError(
                        `The smallest amount you can move off a card is $${minimum.toFixed(2)}. ` +
                          `This card holds ${formatCardAmount(balance, 'USD')}.`,
                      );
                      return;
                    }
                    resetPinState();
                    setMode('withdraw-pin');
                  }}
                />
              </>
            )}

            {/* ── CARD CONTROLS: PIN ── */}
            {mode === 'controls-pin' && (
              <PinStepUp
                summary={describeControlChange(pendingControls, last4)}
                onComplete={(pin) => submitControls(pin)}
                onBack={goBack}
                biometricScope="card_fund"
                onBiometricAuthorized={(nonce) => submitControls(undefined, nonce)}
                error={pinError}
                loading={busy}
                attemptsLeft={attemptsLeft}
              />
            )}

            {/* ── WITHDRAW: PIN ── */}
            {mode === 'withdraw-pin' && (
              <PinStepUp
                /*
                  Short enough to fit, and it still names both ends of the movement.
                  
                  Was "Move ₦1,001.00 from your card ending 0296 to your wallet." — reported as the
                  amount being cut off. `••0296` is the masked form used everywhere else on this screen
                  and saves fourteen characters, which is the difference between two comfortable lines
                  and a third that gets clipped. The authorisation still states exactly what it
                  authorises, which is the rule for this prompt: how much, from where, to where.
                */
                summary={
                  isUsd && withdrawPreview.data?.conversion
                    ? `Withdraw ${formatCardAmount(withdrawAmountNum, 'USD')} from ••${last4} to your wallet — ${formatCardAmount(withdrawPreview.data.conversion.amountNgn, 'NGN')}.`
                    : `Withdraw ${formatCardAmount(withdrawAmountNum, card?.currency ?? 'NGN')} from ••${last4} to your wallet.`
                }
                onComplete={(pin) => submitWithdraw(pin)}
                onBack={goBack}
                biometricScope="card_withdraw"
                onBiometricAuthorized={(nonce) => submitWithdraw(undefined, nonce)}
                error={pinError}
                loading={busy}
                attemptsLeft={attemptsLeft}
              />
            )}

            {/* ── CARD SETTINGS ── */}
            {mode === 'settings' && (
              <>
                <Text style={[styles.h2, { color: colors.foreground }]}>Card Settings</Text>
                <Text style={[styles.subtle, { color: colors.mutedForeground }]}>
                  •••• {last4} · {(card.currency ?? 'USD').toUpperCase()}
                </Text>

                <View style={[styles.rows, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                  {/*
                    Labelled off `isFrozen` — the same signal as the card face and the detail button.

                    It read `card.status === 'frozen'`, which is FALSE for `freeze_pending` and
                    `unfreeze_pending`, both of which the server reports as "Frozen by you". So on a
                    card stuck mid-transition this row said "Freeze Card · Temporarily block all
                    transactions" while the card above it said FROZEN BY YOU — and tapping it sent an
                    UNFREEZE. Three descriptions of one card, two of them wrong.
                  */}
                  <SettingsRow
                    icon="pause-circle"
                    label={isFrozen ? 'Unfreeze Card' : 'Freeze Card'}
                    hint={
                      cardTransitioning
                        ? 'Still being applied — tap to try again'
                        : isFrozen
                          ? 'Re-enable your card for transactions'
                          : 'Temporarily block all transactions on this card'
                    }
                    onPress={confirmFreeze}
                    disabled={busy}
                  />
                  <SettingsRow
                    icon="bell"
                    label="Transaction Alerts"
                    hint={
                      card.alertsEnabled
                        ? "You'll see alerts for fund, withdrawal & status changes on this card"
                        : 'Alerts are off — activity is still logged in your card history'
                    }
                    badge={card.alertsEnabled ? 'ACTIVE' : 'OFF'}
                    badgeTone={card.alertsEnabled ? 'success' : 'muted'}
                    onPress={toggleAlerts}
                    disabled={busy}
                  />
                  {/*
                    ── Not offered at all when the issuer holds no PIN for this card ────

                    Swerv have confirmed there is no PIN-management API for USD Visa or Mastercard
                    virtual cards; `PATCH /cards/{id}/pin` is NGN Verve only. The capability was
                    already known here (`issuerHoldsPin === false`) and was spent on WORDING — the
                    row still opened a PIN pad, still said "Choose your card PIN", and then explained
                    that no card machine would ever ask for it.

                    A four-digit code a customer is asked to choose, remember and confirm, which
                    nothing they will ever touch can validate, is not a feature with careful copy. It
                    is a dead control, and the product owner asked for it gone from the dollar card.
                    PulsePay's own money movement is gated by the transaction PIN, which is
                    unaffected.

                    `=== false` and not `!card.issuerHoldsPin`: a response from a server mid-deploy
                    omits the field, and a missing field must not silently hide a working feature on
                    a naira card.
                  */}
                  {card.issuerHoldsPin === false ? null : (
                    <SettingsRow
                      icon="key"
                      label="Card PIN"
                      /*
                        No `issuerHoldsPin` branch left in the copy: the row only exists now when the
                        issuer DOES hold the PIN, so "for POS & ATM" is true wherever it is read.
                        Previously this line was the entire accommodation for a card whose PIN no
                        terminal would ever validate.
                      */
                      hint={
                        card.hasCardPin
                          ? 'Change your card PIN for POS & ATM'
                          : 'Set a PIN for POS & ATM payments'
                      }
                      onPress={() => {
                        setNewCardPin('');
                        setCardPinStep('enter');
                        setCardPinError('');
                        resetPinState();
                        setMode('card-pin');
                      }}
                    />
                  )}
                  <SettingsRow
                    icon="sliders"
                    label="Card Controls"
                    /*
                      The hint names where these are enforced, because it is not the issuer.

                      Swerv exposes no per-card controls API, so these three are PulsePay's own
                      checks on PulsePay's own paths — real, and narrower than the row implied. A
                      customer switching "online payments" off and believing their card had been
                      disabled at the network would be relying on something we cannot do; freezing
                      the card is the control that reaches the issuer, and it is one row above.
                    */
                    hint="Limits and switches PulsePay applies to this card"
                    onPress={() => {
                      // Seed the input from the card's current limit, so opening the
                      // screen and saving cannot silently clear a limit already set.
                      setLimitInput(
                        card.spendingLimitUsd === null || card.spendingLimitUsd === undefined
                          ? ''
                          : String(card.spendingLimitUsd),
                      );
                      setActionError('');
                      setMode('card-controls');
                    }}
                  />
                  {/*
                    ── Only where the issuer can actually answer ───────────────────────

                    Swerv has no merchant-token API. Tapping this on a Swerv-issued card produced
                    "Something went wrong on our side. Please try again, or contact support if it
                    keeps happening" — a retry prompt for a request that can never succeed, and an
                    invitation to raise a support ticket about a feature the card does not have.

                    The server now declares the capability per card (`supportsMerchantTokens`) so the
                    row is simply absent. Freezing the card is the honest way to stop a recurring
                    charge on a card whose issuer will not enumerate them, and it is two rows up.

                    `=== false` for the same reason as the PIN row above: an older response omitting
                    the field must not hide a row that works for another issuer's cards.
                  */}
                  {card.supportsMerchantTokens === false ? null : (
                    <SettingsRow
                      icon="link-2"
                      label="Connected Subscriptions"
                      hint="Manage & revoke merchant billing access"
                      onPress={() => { setActionError(''); setMode('merchants'); }}
                    />
                  )}
                  <SettingsRow
                    icon="help-circle"
                    label="Card Support"
                    hint="Get help with disputes, limits, and more"
                    onPress={() => router.push('/support')}
                  />
                  <SettingsRow
                    icon="trash-2"
                    label="Delete Card"
                    hint="Permanently remove this card — cannot be undone"
                    destructive
                    /*
                     * Names the card, states the balance, and says what happens to it.
                     *
                     * IMPORTANT correction to how this is often described: terminating
                     * does NOT sweep the balance back to the wallet. The card is
                     * cancelled at the issuer and the money is stranded until support
                     * recovers it. Telling a customer their balance "will stay in your
                     * main wallet" would be a false assurance that costs them real
                     * money, so this says the opposite, in the imperative, and blocks
                     * the action while there is anything left on the card.
                     */
                    onPress={() => {
                      const label = `${card.cardType?.trim() || 'Card'} ending ${last4}`;
                      if (balance > 0) {
                        setDialog({
                          tone: 'warning',
                          title: 'Withdraw your balance first',
                          message:
                            `${label} still holds ${formatCardAmount(balance, card.currency)}.\n\n` +
                            'Terminating does NOT move this money for you. Once the card is ' +
                            'cancelled the balance can only be recovered by contacting us.\n\n' +
                            'Withdraw it to your PulsePay wallet, then terminate.',
                          actions: [
                            { label: 'Cancel', quiet: true },
                            {
                              label: 'Withdraw now',
                              onPress: () => { setActionError(''); setWithdrawAmount(''); setMode('withdraw'); },
                            },
                          ],
                        });
                        return;
                      }
                      setDialog({
                        tone: 'warning',
                        title: 'Terminate this card?',
                        message:
                          `${label}\nBalance: ${formatCardAmount(balance, card.currency)}\n\n` +
                          'It will be cancelled and stop working immediately — ' +
                          'including for any merchant that bills it on a subscription.\n\n' +
                          'This cannot be undone. A terminated card can never be reactivated, and you ' +
                          'will need to create a new one.',
                        actions: [
                          { label: 'Cancel', quiet: true },
                          {
                            label: 'Terminate',
                            destructive: true,
                            onPress: () => { resetPinState(); setMode('terminate-pin'); },
                          },
                        ],
                      });
                    }}
                    last
                  />
                </View>
              </>
            )}

            {/* ── CARD PIN ── */}
            {mode === 'card-pin' && (
              <>
                {/*
                  ── ONE LINE, NOT A PANEL ───────────────────────────────────────────
                  
                  This was a bordered card holding a title and two full sentences, and the owner's
                  report was blunt: "they is too much word on that place I am trying to create my card
                  pin". They were right, and the screenshot shows why — that panel plus a weak-PIN
                  warning banner pushed the keypad so far down that its bottom row was cut off the
                  screen. Explanatory copy that displaces the control it explains has stopped helping.
                  
                  THE POINT IT WAS MAKING IS KEPT, because it is a real hazard and not a nicety:
                  PulsePay has two four-digit secrets, and somebody who types their transaction PIN
                  here would hand the code that moves their money to every POS terminal they ever tap.
                  What changes is that the distinction is now made where the confusion actually
                  happens — one short line under the step's own heading — instead of as standing
                  furniture above it. The server still BLOCKS a card PIN equal to the transaction PIN
                  (`CARD_PIN_MUST_DIFFER_MESSAGE`), which is the guarantee; this line is the warning.
                */}
                <Text style={[styles.pinExplainBody, { color: colors.mutedForeground, marginBottom: 14 }]}>
                  {card.issuerHoldsPin === false
                    ? "This PIN secures card actions inside PulsePay. This card type isn't used at ATMs or card terminals."
                    : 'This PIN is for shops, POS and ATMs — not for moving money.'}
                </Text>

                {/*
                  Weak-PIN advisory for the card PIN they just chose. Warns, never blocks.
                  
                  The birth-year rule that used to fire here is gone — see `pin-policy`. It was the
                  other half of the crowding, and on the owner's instruction it is not PulsePay's call.
                */}
                {cardPinWarning && cardPinStep !== 'enter' ? (
                  <Banner tone="warning" message={cardPinWarning} />
                ) : null}

                {cardPinStep === 'authorise' ? (
                  /*
                   * The last step switches to the TRANSACTION PIN, which is what the
                   * server requires as authorisation for changing a card PIN
                   * (`{ pin, transferPin }`). Its own heading names it explicitly so
                   * the switch between the two secrets is unmistakable.
                   */
                  <PinStepUp
                    title="Now confirm with your transaction PIN"
                    summary={`Set the card PIN for your card ending ${last4}.`}
                    note="Your transaction PIN authorises the change. The card PIN you just chose is what you'll use at ATMs and POS."
                    onComplete={submitCardPin}
                    /*
                     * Steps BACK to the confirm stage rather than abandoning the flow — `goBack`
                     * already encodes that, and it matters here more than anywhere: the customer has
                     * chosen and re-typed a card PIN by this point, and throwing it away because they
                     * wanted to check the previous screen would be its own bug report.
                     */
                    onBack={goBack}
                    error={pinError}
                    loading={busy}
                    attemptsLeft={attemptsLeft}
                  />
                ) : (
                  <PinPad
                    key={cardPinStep}
                    label={
                      cardPinStep === 'enter'
                        ? card.hasCardPin
                          ? 'Enter your new card PIN'
                          : 'Choose your card PIN'
                        : 'Re-enter your card PIN'
                    }
                    error={cardPinError}
                    loading={busy}
                    onComplete={(pin) => {
                      if (cardPinStep === 'enter') {
                        setNewCardPin(pin);
                        /*
                         * Advisory only, and shown here rather than after submitting.
                         *
                         * The transaction-PIN flow has warned about 0000 / 1234 /
                         * 1212 / birth years since it was written; the card PIN — the
                         * one typed into ATMs and shop terminals — had no such check
                         * at all. Same words, from the shared policy module, so the
                         * warning the server would give and the warning shown here
                         * cannot diverge.
                         *
                         * It does not block: the server does not refuse a weak PIN
                         * either, and a client-only rule would mean a PIN that can be
                         * set on web but not here.
                         */
                        setCardPinWarning(describePinWeakness(pin) ?? '');
                        setCardPinError('');
                        setCardPinStep('confirm');
                        return;
                      }
                      if (pin !== newCardPin) {
                        /*
                         * Mismatch returns to the FIRST step, not the second. Asking
                         * them to re-confirm against a PIN they may have mistyped
                         * originally would loop them against the wrong target.
                         */
                        setCardPinError('Those PINs do not match. Start again.');
                        setNewCardPin('');
                        setCardPinWarning('');
                        setCardPinStep('enter');
                        return;
                      }
                      setCardPinError('');
                      resetPinState();
                      setCardPinStep('authorise');
                    }}
                  />
                )}
              </>
            )}

            {/* ── CARD CONTROLS ── */}
            {mode === 'card-controls' && (
              <>
                <Text style={[styles.h2, { color: colors.foreground }]}>Card Controls</Text>
                <Text style={[styles.subtle, { color: colors.mutedForeground }]}>•••• {last4}</Text>

                <View style={[styles.rows, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                  <ToggleRow
                    icon="globe"
                    label="Online Payments"
                    hint="E-commerce & web purchases"
                    value={card.onlinePaymentsEnabled !== false}
                    disabled={busy}
                    onToggle={(v) => updateControls({ onlinePaymentsEnabled: v })}
                  />
                  <ToggleRow
                    icon="wifi"
                    label="Contactless / Tap-to-Pay"
                    hint="NFC & tap payments at POS"
                    value={card.contactlessEnabled !== false}
                    disabled={busy}
                    onToggle={(v) => updateControls({ contactlessEnabled: v })}
                    last
                  />
                </View>

                <View style={[styles.limitCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                  <Text style={[styles.limitLabel, { color: colors.foreground }]}>
                    Per-Transaction Limit
                  </Text>
                  <Text style={[styles.limitHint, { color: colors.mutedForeground }]}>
                    Max spend per transaction (USD). Leave empty for no limit.
                  </Text>
                  {/*
                    A dollar limit, so `currency="USD"`: `$` prefix, no naira words. The label is
                    already carried by the two lines above, which is why `FormInput` was being
                    passed `label=""` — the empty string still reserved its line.
                  */}
                  <CurrencyInput
                    placeholder="e.g. 100"
                    value={limitInput}
                    onChangeValue={setLimitInput}
                    currency="USD"
                    accessibilityLabel="Per-transaction limit in dollars"
                    testID="card-limit-amount"
                  />
                  <View style={styles.actionRow}>
                    <Button
                      title="Save limit"
                      style={styles.halfBtn}
                      loading={busy}
                      onPress={() => {
                        const parsed = parseFloat(limitInput);
                        if (limitInput.trim() && (!Number.isFinite(parsed) || parsed <= 0)) {
                          setActionError('Enter a limit greater than zero, or clear it.');
                          return;
                        }
                        // An empty field means "no limit" — sent as an explicit null
                        // so the server clears it rather than leaving the old value.
                        void updateControls({
                          spendingLimitUsd: limitInput.trim() ? parsed : null,
                        });
                      }}
                    />
                    <Button
                      title="Clear"
                      variant="outline"
                      style={styles.halfBtn}
                      disabled={busy || !limitInput.trim()}
                      onPress={() => {
                        setLimitInput('');
                        void updateControls({ spendingLimitUsd: null });
                      }}
                    />
                  </View>
                </View>

                {actionError ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
                    <Feather name="alert-circle" size={15} color={colors.destructive} />
                    <Text style={[styles.noticeText, { color: colors.destructive }]}>{actionError}</Text>
                  </View>
                ) : null}

                <View style={[styles.explain, { backgroundColor: colors.muted, borderColor: colors.border, borderRadius: 14 }]}>
                  <Text style={[styles.explainText, { color: colors.mutedForeground }]}>
                    Changes take effect immediately. Blocking online payments prevents all
                    e-commerce purchases but does not affect ATM withdrawals.
                  </Text>
                </View>
              </>
            )}

            {/* ── CONNECTED SUBSCRIPTIONS ── */}
            {mode === 'merchants' && (
              <>
                <Text style={[styles.h2, { color: colors.foreground }]}>Connected Subscriptions</Text>
                <Text style={[styles.subtle, { color: colors.mutedForeground }]}>
                  •••• {last4} · {(card.currency ?? 'USD').toUpperCase()} card
                </Text>

                {/*
                  This list comes from the ISSUER, not from our database, so it shows
                  what can actually charge the card rather than what we happen to
                  have recorded. Revoking is refused on a frozen card, so that is
                  said up front instead of surfacing as a failure per row.
                */}
                {card.status === 'frozen' && (
                  <View style={[styles.notice, { backgroundColor: `${colors.warning}14`, borderRadius: 14 }]}>
                    <Feather name="alert-circle" size={15} color={colors.warning} />
                    <Text style={[styles.noticeText, { color: colors.foreground }]}>
                      Unfreeze your card before revoking merchant access.
                    </Text>
                  </View>
                )}

                {merchantsQ.isLoading ? (
                  <ActivityIndicator color={colors.primary} style={{ marginTop: 24 }} />
                ) : merchantsQ.isError ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
                    <Feather name="alert-circle" size={15} color={colors.destructive} />
                    <Text style={[styles.noticeText, { color: colors.destructive }]}>
                      {toUserMessage(merchantsQ.error, 'card')}
                    </Text>
                  </View>
                ) : (merchantsQ.data ?? []).length === 0 ? (
                  <View style={[styles.emptyCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                    <Feather name="link-2" size={22} color={colors.mutedForeground} />
                    <Text style={[styles.emptyTitle, { color: colors.foreground }]}>
                      No merchants connected
                    </Text>
                    <Text style={[styles.emptyBody, { color: colors.mutedForeground }]}>
                      When you save this card with a merchant for recurring billing — a streaming
                      service, for example — it will appear here and you can revoke it.
                    </Text>
                  </View>
                ) : (
                  <View style={[styles.rows, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                    {(merchantsQ.data ?? []).map((token, i, arr) => (
                      <View
                        key={token.id}
                        style={[
                          styles.row,
                          i < arr.length - 1 && {
                            borderBottomColor: colors.border,
                            borderBottomWidth: StyleSheet.hairlineWidth,
                          },
                        ]}
                      >
                        <View style={[styles.rowIcon, { backgroundColor: `${colors.primary}18` }]}>
                          <Feather name="repeat" size={17} color={colors.primary} />
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.rowLabel, { color: colors.foreground }]}>
                            {token.merchantName}
                          </Text>
                          <Text style={[styles.rowHint, { color: colors.mutedForeground }]}>
                            {token.lastChargeDate
                              ? `Last charged ${new Date(token.lastChargeDate).toLocaleDateString('en-NG')}`
                              : 'Can charge this card'}
                          </Text>
                        </View>
                        <TouchableOpacity
                          onPress={() =>
                            setDialog({
                              tone: 'warning',
                              title: `Revoke ${token.merchantName}?`,
                              message: `${token.merchantName} will no longer be able to charge this card. Any active subscription with them may stop working.`,
                              actions: [
                                { label: 'Cancel', quiet: true },
                                {
                                  label: 'Revoke',
                                  destructive: true,
                                  onPress: () => void revokeMerchant(token),
                                },
                              ],
                            })
                          }
                          disabled={busy || card.status === 'frozen'}
                          style={[
                            styles.revokeBtn,
                            {
                              borderColor: colors.destructive,
                              opacity: busy || card.status === 'frozen' ? 0.4 : 1,
                            },
                          ]}
                          accessibilityRole="button"
                          accessibilityLabel={`Revoke ${token.merchantName}`}
                        >
                          <Text style={[styles.revokeText, { color: colors.destructive }]}>Revoke</Text>
                        </TouchableOpacity>
                      </View>
                    ))}
                  </View>
                )}

                {actionError ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
                    <Feather name="alert-circle" size={15} color={colors.destructive} />
                    <Text style={[styles.noticeText, { color: colors.destructive }]}>{actionError}</Text>
                  </View>
                ) : null}
              </>
            )}

            {/* ── TRANSACTIONS ── */}
            {mode === 'transactions' && (
              <>
                {txQ.isLoading ? (
                  <View style={{ paddingVertical: 28, alignItems: 'center' }}>
                    <ActivityIndicator color={colors.primary} />
                  </View>
                ) : txQ.isError ? (
                  <Banner tone="error" message={toUserMessage(txQ.error)} />
                ) : (txQ.data?.length ?? 0) === 0 ? (
                  /*
                   * A card with no spend yet is a normal state, not an error. Says what
                   * WILL appear here rather than only that nothing has, so a customer who
                   * just created a card is not left wondering whether it is broken.
                   */
                  <View style={{ paddingVertical: 28, alignItems: 'center', gap: 8 }}>
                    <Feather name="credit-card" size={26} color={colors.mutedForeground} />
                    <Text style={[styles.rowLabel, { color: colors.foreground }]}>
                      No transactions yet
                    </Text>
                    <Text
                      style={[styles.rowHint, { color: colors.mutedForeground, textAlign: 'center' }]}
                    >
                      Purchases you make with this card will appear here.
                    </Text>
                  </View>
                ) : (
                  <View
                    style={[
                      styles.rows,
                      { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 },
                    ]}
                  >
                    {(txQ.data ?? []).map((tx, i, arr) => {
                      const title = transactionTitle(tx);
                      // Non-null when this is PulsePay's own operation rather than a purchase.
                      const ownOp = ownOperationLabel(tx);
                      const ownOperationColor =
                        ownOp?.icon === 'arrow-down-left'
                          ? colors.credit
                          : ownOp?.icon === 'arrow-up-right'
                            ? colors.destructive
                            : colors.mutedForeground;
                      const location = merchantLocation(tx);
                      const amount = Number(tx.amount);
                      /*
                       * A credit or a reversal returns money TO the card; everything else
                       * takes it away. Derived from the type rather than from the sign of
                       * `amount`, which the ledger stores unsigned.
                       */
                      const incoming = tx.type === 'CREDIT' || tx.status === 'REVERSED';
                      /*
                       * Only SUCCESS is presented as settled money.
                       *
                       * Everything else — PENDING, FAILED, DECLINED, REVERSED — is shown
                       * with its status spelled out, because the same mistake was already
                       * shipped once on the bill screens: rendering an unconfirmed payment
                       * as though it had completed. A pending authorisation that a
                       * customer reads as final is how a card gets used twice.
                       */
                      const settled = tx.status === 'SUCCESS';
                      return (
                        /*
                          ── TAPPABLE ────────────────────────────────────────────────────
                          These rows were inert `View`s. A statement line a customer cannot open is
                          a dead end: the reference they need to quote to support, the merchant's
                          city, and the exact time were all on the row the server had already sent
                          and none of it was reachable.

                          Opens the `'transaction-detail'` MODE — never a route. See the note on
                          that mode for why: `/transaction-detail` resolves ids against the WALLET
                          ledger, and any new route leaves `CARD_SECTION_PREFIXES` and re-locks the
                          card session.

                          `activeOpacity` matches the other tappable rows in this file.
                        */
                        <TouchableOpacity
                          key={tx.id}
                          activeOpacity={0.7}
                          onPress={() => {
                            setSelectedTxId(tx.id);
                            setMode('transaction-detail');
                          }}
                          accessibilityRole="button"
                          /*
                            Spoken as one sentence, in the order a statement is read: what, which
                            way, how much, when — then the status, but only when it is not settled,
                            because "successful" on every one of a hundred rows is noise. The
                            direction is worded rather than left to the +/− glyph and the colour,
                            neither of which a screen reader conveys.
                          */
                          accessibilityLabel={[
                            title,
                            incoming ? 'received' : 'paid',
                            formatCardAmount(Math.abs(amount), tx.currency),
                            tx.createdAt
                              ? new Date(tx.createdAt).toLocaleDateString('en-NG', {
                                  day: 'numeric',
                                  month: 'long',
                                  year: 'numeric',
                                })
                              : null,
                            settled ? null : tx.status,
                          ]
                            .filter(Boolean)
                            .join(', ')}
                          accessibilityHint="Opens the full transaction details"
                          style={[
                            styles.row,
                            styles.transactionRow,
                            i < arr.length - 1 && {
                              borderBottomColor: colors.border,
                              borderBottomWidth: StyleSheet.hairlineWidth,
                            },
                          ]}
                        >
                          {/*
                            A PulsePay operation gets a GLYPH; only a merchant gets a mark.
                            
                            Reported as the statement not looking premium: funding, withdrawal and fee
                            rows were drawing two-letter initials taken from the internal description —
                            `FU`, `FN`, `WT`, `CI`. Initials stand for a business, and none of these
                            rows has one: nobody was paid, the money moved between the customer's own
                            card and wallet, or a fee was charged. A card glyph says what the row is;
                            `CI` says nothing at all.
                          */}
                          {ownOp ? (
                            <View
                              style={{
                                width: 40,
                                height: 40,
                                borderRadius: 12,
                                alignItems: 'center',
                                justifyContent: 'center',
                                backgroundColor: `${ownOperationColor}1A`,
                              }}
                            >
                              <Feather name={ownOp.icon} size={17} color={ownOperationColor} />
                            </View>
                          ) : (
                            <MerchantMark merchant={tx.merchant} title={title} size={40} />
                          )}
                          {/*
                            `minWidth: 0` lets long titles wrap inside the space left by the
                            non-shrinking amount. No line cap is used: a statement title must end in
                            its actual words, never an ellipsis, while the amount remains fully visible.
                          */}
                          <View style={{ flex: 1, minWidth: 0, marginLeft: 12, marginRight: 8 }}>
                            <Text
                              style={[
                                styles.rowLabel,
                                styles.transactionTitle,
                                { color: colors.foreground },
                              ]}
                            >
                              {title}
                            </Text>
                            <Text numberOfLines={1} style={[styles.rowHint, { color: colors.mutedForeground }]}>
                              {[
                                tx.createdAt
                                  ? new Date(tx.createdAt).toLocaleDateString('en-NG', {
                                      day: 'numeric',
                                      month: 'short',
                                    })
                                  : null,
                                location,
                                // Spelled out rather than colour-coded alone: colour is
                                // not available to every customer and is lost in a
                                // screenshot sent to support.
                                settled ? null : tx.status,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </Text>
                          </View>
                          <Text
                            style={[
                              styles.rowLabel,
                              styles.transactionAmount,
                              {
                                /*
                                 * `credit`, not `primary`. Money arriving is the one green in the
                                 * product (constants/colors.ts); `primary` is coral, which is the
                                 * colour of every button on the screen — so an inflow amount read
                                 * as tappable and lost the green-in / neutral-out distinction that
                                 * is read before any word is. The row's own direction icon is
                                 * already green, so the amount beside it was coral next to green.
                                 *
                                 * `card-detail.tsx` is allowlisted for `colors.credit` in
                                 * `lib/__tests__/successIsBrandCoral.test.ts` for exactly this —
                                 * "incoming vs outgoing card activity amounts". Outgoing stays
                                 * `foreground` and unsettled stays muted.
                                 */
                                color: !settled
                                  ? colors.mutedForeground
                                  : incoming
                                    ? colors.credit
                                    : colors.foreground,
                              },
                            ]}
                          >
                            {incoming ? '+' : '−'}
                            {formatCardAmount(Math.abs(amount), tx.currency)}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                )}
              </>
            )}

            {/* ── ONE TRANSACTION, IN FULL ── */}
            {mode === 'transaction-detail' && (
              <CardTransactionDetail
                tx={(txQ.data ?? []).find((t) => t.id === selectedTxId) ?? null}
                onBack={goBack}
              />
            )}

            {/* ── TERMINATE ── */}
            {mode === 'terminate-pin' && (
              <>
                <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
                  <Feather name="alert-triangle" size={16} color={colors.destructive} />
                  <Text style={[styles.noticeText, { color: colors.destructive }]}>
                    This cancels the card immediately and permanently. A terminated
                    card can never be reactivated.
                  </Text>
                </View>

                <PinStepUp
                  summary={`Permanently terminate your card ending ${last4}.`}
                  note={
                    balance > 0
                      ? `This card still holds ${formatCardAmount(balance, card.currency)}. Terminating does not move it — withdraw it first.`
                      : 'Terminating does not move funds. Withdraw any balance first.'
                  }
                  onComplete={(pin) => submitTerminate(pin)}
                  onBack={goBack}
                  biometricScope="card_terminate"
                  onBiometricAuthorized={(nonce) => submitTerminate(undefined, nonce)}
                  error={pinError}
                  loading={busy}
                  attemptsLeft={attemptsLeft}
                />
              </>
            )}
          </>
        )}
      </ScrollView>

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

/** A control that can be switched on or off, for the Card Controls screen. */
function ToggleRow({
  icon,
  label,
  hint,
  value,
  onToggle,
  disabled,
  last,
}: {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  hint: string;
  value: boolean;
  onToggle: (next: boolean) => void;
  disabled?: boolean;
  last?: boolean;
}) {
  const colors = useColors();
  return (
    <View
      style={[
        styles.row,
        !last && { borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
        disabled && { opacity: 0.6 },
      ]}
    >
      <View style={[styles.rowIcon, { backgroundColor: `${colors.primary}18` }]}>
        <Feather name={icon} size={17} color={colors.primary} />
      </View>
      {/*
        `minWidth: 0` + `marginRight`, and the label may shrink.

        Reported with a screenshot: on "Contactless / Tap-to-Pay" the ENABLED badge was drawn UNDER the
        switch. The label had its intrinsic width, the badge sat after it, and together they overflowed
        the row — so the badge and the control collided. A toggle whose state label is hidden behind the
        toggle is worse than no label.

        The label truncates and the badge does not: which control this is stays readable from the icon
        and the hint beneath, whereas a clipped "ENABL…" is just wrong.
      */}
      <View style={{ flex: 1, minWidth: 0, marginRight: 10 }}>
        <View style={styles.rowLabelLine}>
          <Text
            numberOfLines={1}
            style={[styles.rowLabel, { color: colors.foreground, flexShrink: 1 }]}
          >
            {label}
          </Text>
          <View
            style={[
              styles.rowBadge,
              { flexShrink: 0 },
              { backgroundColor: value ? `${colors.success}1F` : `${colors.destructive}1F` },
            ]}
          >
            <Text
              style={[
                styles.rowBadgeText,
                { color: value ? colors.success : colors.destructive },
              ]}
            >
              {value ? 'ENABLED' : 'BLOCKED'}
            </Text>
          </View>
        </View>
        <Text style={[styles.rowHint, { color: colors.mutedForeground }]}>{hint}</Text>
      </View>
      <Switch
        value={value}
        onValueChange={onToggle}
        disabled={disabled}
        trackColor={{ false: colors.border, true: `${colors.primary}80` }}
        thumbColor={value ? colors.primary : colors.mutedForeground}
      />
    </View>
  );
}

function SettingsRow({
  icon,
  label,
  hint,
  onPress,
  badge,
  badgeTone,
  destructive,
  disabled,
  last,
}: {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  hint: string;
  onPress: () => void;
  badge?: string;
  badgeTone?: 'success' | 'muted';
  destructive?: boolean;
  disabled?: boolean;
  last?: boolean;
}) {
  const colors = useColors();
  const tint = destructive ? colors.destructive : colors.primary;
  return (
    <TouchableOpacity
      style={[
        styles.row,
        !last && { borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
        disabled && { opacity: 0.5 },
      ]}
      onPress={onPress}
      disabled={disabled}
      activeOpacity={0.7}
      accessibilityRole="button"
    >
      <View style={[styles.rowIcon, { backgroundColor: `${tint}18` }]}>
        <Feather name={icon} size={17} color={tint} />
      </View>
      <View style={{ flex: 1 }}>
        <View style={styles.rowLabelLine}>
          <Text style={[styles.rowLabel, { color: destructive ? colors.destructive : colors.foreground }]}>
            {label}
          </Text>
          {badge ? (
            <View
              style={[
                styles.rowBadge,
                { backgroundColor: badgeTone === 'success' ? `${colors.success}1F` : colors.muted },
              ]}
            >
              <Text
                style={[
                  styles.rowBadgeText,
                  { color: badgeTone === 'success' ? colors.success : colors.mutedForeground },
                ]}
              >
                {badge}
              </Text>
            </View>
          ) : null}
        </View>
        <Text style={[styles.rowHint, { color: colors.mutedForeground }]}>{hint}</Text>
      </View>
      <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
    </TouchableOpacity>
  );
}

/**
 * One card transaction, in full — the receipt behind a statement row.
 *
 * ## Where the data comes from
 *
 * The row itself, passed down from `txQ.data`. No new endpoint and no second fetch:
 * `GET /api/cards/:cardId/transactions` already spreads the whole `card_transactions` row and
 * withholds only `merchantMid`, so everything shown here was already in the payload the list
 * rendered. A fetch-by-id would also have needed a route keyed on `card_transactions.id`, which is
 * the identity collision the mode note above exists to avoid.
 *
 * `tx` is nullable and handled, rather than asserted. The list can refetch while this is open, and
 * a row can vanish from it — `collapseExactFundingDuplicates` runs server-side, so a duplicate
 * proven after the fact is collapsed away. A missing row says so and offers the way back; it does
 * not crash the card screen.
 *
 * ## Presentation rules inherited from the list, deliberately
 *
 * The direction, the colour and the label all come from the same three helpers the row uses —
 * `ownOperationLabel` / `transactionTitle` / `merchantLocation` — so a charge cannot be titled
 * "Refund to card" in the list and something else here. `incoming` is derived from type and status
 * rather than the sign of `amount`, which the ledger stores unsigned.
 */
function CardTransactionDetail({
  tx,
  onBack,
}: {
  tx: CardTransaction | null;
  onBack: () => void;
}) {
  const colors = useColors();

  if (!tx) {
    return (
      <View style={{ paddingVertical: 28, alignItems: 'center', gap: 10 }}>
        <Feather name="search" size={26} color={colors.mutedForeground} />
        <Text style={[styles.rowLabel, { color: colors.foreground }]}>
          This transaction is no longer listed
        </Text>
        <Text style={[styles.rowHint, { color: colors.mutedForeground, textAlign: 'center' }]}>
          It may have been merged with another entry. Go back to see the current list.
        </Text>
        <TouchableOpacity onPress={onBack} accessibilityRole="button" hitSlop={8}>
          <Text style={[styles.rowHint, { color: colors.primary }]}>Back to transactions</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const title = transactionTitle(tx);
  const ownOp = ownOperationLabel(tx);
  const location = merchantLocation(tx);
  const amount = Number(tx.amount);
  const incoming = tx.type === 'CREDIT' || tx.status === 'REVERSED';
  const settled = tx.status === 'SUCCESS';

  /*
   * The reference, in the provider's own namespace and never conflated.
   *
   * `providerReference` first because it is the value the issuer expects quoted back;
   * `providerTransactionId` and the legacy untyped `providerRef` are fallbacks for rows written
   * before those columns were split. Null on genuinely old rows, which is why the whole block is
   * conditional rather than rendering "—" and implying the reference is missing rather than
   * never recorded.
   */
  const reference =
    tx.providerReference?.trim() ||
    tx.providerTransactionId?.trim() ||
    tx.providerRef?.trim() ||
    '';

  const when = tx.createdAt ? new Date(tx.createdAt) : null;
  const merchantName = tx.merchant?.label?.trim() || tx.merchantName?.trim() || '';

  return (
    <>
      {/*
        The amount leads, because it is the one thing a customer opened this to check. Same colour
        rule as the list row: unsettled money is muted, incoming is `credit` — the money-in green —
        and outgoing is plain, with the sign as a glyph so the direction survives a screenshot and a
        colour-blind reader.

        It used to be `colors.primary` here and on the row, which is coral. The disc directly above
        this figure is already green for an inflow, so the ticket showed a green icon over a coral
        amount for the same fact.
      */}
      <View style={{ alignItems: 'center', gap: 6, paddingVertical: 18 }}>
        {ownOp ? (
          <View
            style={{
              width: 52,
              height: 52,
              borderRadius: 16,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: `${
                ownOp.icon === 'arrow-down-left'
                  ? colors.credit
                  : ownOp.icon === 'arrow-up-right'
                    ? colors.destructive
                    : colors.mutedForeground
              }1A`,
            }}
          >
            <Feather
              name={ownOp.icon}
              size={22}
              color={
                ownOp.icon === 'arrow-down-left'
                  ? colors.credit
                  : ownOp.icon === 'arrow-up-right'
                    ? colors.destructive
                    : colors.mutedForeground
              }
            />
          </View>
        ) : (
          <MerchantMark merchant={tx.merchant} title={title} size={52} />
        )}
        <Text
          style={[
            styles.transactionDetailAmount,
            {
              color: !settled
                ? colors.mutedForeground
                : incoming
                  ? colors.credit
                  : colors.foreground,
            },
          ]}
        >
          {incoming ? '+' : '−'}
          {formatCardAmount(Math.abs(amount), tx.currency)}
        </Text>
        <Text style={[styles.rowLabel, { color: colors.foreground, textAlign: 'center' }]}>
          {title}
        </Text>
      </View>

      <View
        style={[
          styles.rows,
          { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 },
        ]}
      >
        {/*
          Status is spelled out rather than colour-coded alone — colour is not available to every
          customer and is lost in a screenshot, which is the form these get sent to support in.
        */}
        <RevealRow label="Status" value={settled ? 'Successful' : tx.status} />
        {/*
          `formatReadableDate`, not a local `toLocaleDateString`.

          This read "11 September 2026" — a full month name, in a product where every other
          customer-facing date is "11 Sep 2026" (the Vault screens, `formatDate` in lib/api.ts).
          The shared formatter also resolves the instant in Africa/Lagos, which the Time row below
          now does too: rendering the two rows in different zones could put a charge made near
          midnight on one day and one clock reading that disagrees with it.
        */}
        <RevealRow label="Date" value={formatReadableDate(when)} />
        {/*
          Separate from the date: a disputed charge is usually identified by its TIME.

          Rendered on a 12-hour clock with a meridiem. It used to be `17:28`, and nothing else a
          customer reads here uses a 24-hour clock — the Vault schedule copy says "1:00 PM". This is
          also the field most likely to be read aloud to support, which is the register it should be
          written in.
        */}
        <RevealRow label="Time" value={formatReadableTime(when)} />
        {merchantName ? <RevealRow label="Merchant" value={merchantName} /> : null}
        {location ? <RevealRow label="Location" value={location} /> : null}
        {/*
          ── NO `Type` ROW ──────────────────────────────────────────────────────
          It rendered `tx.type` — a raw database enum, so a card top-up ticket said `Type: CREDIT`.

          Deleted rather than humanised. The title above already says what this was ("Card Top-Up",
          from `transactionTitle`), and the signed amount with its direction icon already says which
          way the money went. A humanised row would be a third statement of the same fact, and a row
          that adds nothing still costs a customer a line to read on a ticket they opened to check
          one number.

          `tx.type` is untouched and still load-bearing everywhere else in this file: `incoming` is
          derived from it, which is what colours the amount and picks the sign.
        */}
        {/*
          Only when the provider actually said so. A missing MCC and an MCC of 0000 are different
          facts, and inventing a row for the first would obscure that.
        */}
        {tx.merchantMcc?.trim() ? (
          <RevealRow label="Category code" value={tx.merchantMcc.trim()} />
        ) : null}
        {tx.isRecurring ? <RevealRow label="Recurring" value="Part of a subscription" /> : null}
        {/*
          The reference, copyable — this is the whole reason a row needed to be openable. Reading a
          provider reference off a screen and retyping it into a support chat is where a dispute
          goes wrong, exactly as with the PAN above. Same `RevealRow` copy affordance.
        */}
        {reference ? <RevealRow label="Reference" value={reference} copyable /> : null}
        {/*
          ── NO `Processed by` ROW, AND NOTHING LIKE IT ─────────────────────────
          This rendered `tx.providerName`, so a customer's own card ticket read "Processed by:
          swerv". Reported by the customer, and rightly: they bank with PulsePay, and who PulsePay
          banks with is not their business. It also hands them somebody else to blame and somebody
          else to chase, for a name nobody at PulsePay support would expect them to know.

          The FIELD stays on `CardTransaction` (lib/cardMerchants.ts) — it is the issuer namespace
          that makes a transaction identity exact, and dedupe reads it. It simply must never be
          rendered. `lib/__tests__/cardTicketPresentation.test.ts` is what keeps it that way.

          Admin surfaces may still show it; staff correspond with the issuer directly and a ticket
          that hid which rail served a charge would make an operator unable to act.
        */}
      </View>
    </>
  );
}

/**
 * One revealed field, with a copy button where the value is worth copying.
 *
 * These three values exist to be typed into somebody else's checkout form, and a
 * 16-digit PAN read off a screen and retyped is where card payments fail —
 * a mistyped digit is indistinguishable from a declined card. `copyValue` is
 * separate because the PAN is DISPLAYED grouped in fours (how it is checked by
 * eye) but COPIED bare, since some checkout fields reject the spaced form.
 */
function RevealRow({
  label,
  value,
  copyValue,
  copyable = false,
  stacked = false,
}: {
  label: string;
  value?: string | null;
  copyValue?: string | null;
  copyable?: boolean;
  /**
   * Put the value BELOW the label, left-aligned, one line per comma-separated part.
   *
   * For the billing address. The default layout right-aligns a value and lets it wrap, which is
   * correct for a PAN or a reference and wrong for an address — "1603 Capitol Avenue, Cheyenne,
   * Wyoming, 82001, US" broke into three ragged right-aligned lines. That is the scattered layout
   * that was reported, and the reason the address was taken off the naira card.
   */
  stacked?: boolean;
}) {
  const colors = useColors();
  const [copied, setCopied] = useState(false);
  const shown = value?.trim() ? value : '—';
  const toCopy = (copyValue ?? value ?? '').trim();

  const handleCopy = async () => {
    if (!toCopy) return;
    await Clipboard.setStringAsync(toCopy);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const copyButton =
    copyable && toCopy ? (
      /*
       * `flexShrink: 0`, so the button is never the thing that gives way. It was half cut off in the
       * report — and a copy affordance that cannot be pressed is worse than none, since the customer
       * has already been told the value is copyable.
       */
      <TouchableOpacity
        onPress={handleCopy}
        hitSlop={12}
        accessibilityRole="button"
        accessibilityLabel={`Copy ${label}`}
        style={styles.revealCopy}
      >
        <Feather name={copied ? 'check' : 'copy'} size={15} color={copied ? colors.success : colors.primary} />
      </TouchableOpacity>
    ) : null;

  if (stacked) {
    return (
      <View style={[styles.revealStack, { borderBottomColor: colors.border }]}>
        <View style={styles.revealStackHead}>
          <Text style={[styles.revealLabel, { color: colors.mutedForeground }]}>{label}</Text>
          {copyButton}
        </View>
        {/*
          Split on the commas the server already joined on, so the client is not re-deriving an
          address it does not own. Copying still yields the single line the server sent, because a
          checkout form wants it on one line.
        */}
        {shown
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean)
          .map((part, i) => (
            <Text
              key={`${i}-${part}`}
              style={[styles.revealStackLine, { color: colors.foreground }]}
              selectable
            >
              {part}
            </Text>
          ))}
      </View>
    );
  }

  return (
    <View style={[styles.revealRow, { borderBottomColor: colors.border }]}>
      <Text style={[styles.revealLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <View style={styles.revealValueWrap}>
        {/*
          `revealValue` carries `flexShrink: 1` and right alignment (see the styles below). Without
          it a long value — the provider reference is the one that does this — was laid out at its
          full intrinsic width and ran off the right edge of the card, taking the copy button with
          it. It wraps to a second line now instead of being clipped, which is why nothing here
          caps `numberOfLines`: a truncated reference is unusable, and it is the value most likely
          to be quoted back to support.
        */}
        <Text style={[styles.revealValue, { color: colors.foreground }]} selectable>
          {shown}
        </Text>
        {copyable && toCopy ? (
          /*
           * `flexShrink: 0`, so the button is never the thing that gives way. It was half cut off
           * in the report — and a copy affordance that cannot be pressed is worse than none, since
           * the customer has already been told the value is copyable.
           */
          <TouchableOpacity
            onPress={handleCopy}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel={`Copy ${label}`}
            style={styles.revealCopy}
          >
            <Feather name={copied ? 'check' : 'copy'} size={15} color={copied ? colors.success : colors.primary} />
          </TouchableOpacity>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  transactionHeaderTitle: {
    flex: 1,
    paddingHorizontal: 8,
    textAlign: 'center',
    fontSize: 15.5,
    lineHeight: 20,
  },
  content: { padding: 20, gap: 14 },
  /*
   * Applied on top of `content` for the PIN steps only. `flexGrow` is what lets the sheet anchor
   * itself to the bottom; the zeroed padding lets the panel meet the screen edges. `gap: 0` because
   * the sheet is the only child in every PIN step but two, and in those two the notice above it
   * carries its own spacing.
   */
  pinStepContent: { flexGrow: 1, padding: 0, paddingBottom: 0, gap: 0 },
  h2: { fontFamily: 'Outfit_700Bold', fontSize: 21, letterSpacing: -0.3 },
  /*
   * The label that `FormInput` used to draw for the amount fields. `CurrencyInput` owns the
   * field and its words preview but not a label, because the two screens that use its `hero`
   * size want the label styled differently — so it stays with the caller.
   */
  field: { gap: 6 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
  subtle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: -8 },
  notFound: { textAlign: 'center', marginTop: 40, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 },

  revealToggle: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  revealToggleText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  revealCard: { padding: 14, borderWidth: StyleSheet.hairlineWidth },
  /*
   * ── VALUES USED TO RUN OFF THE RIGHT EDGE OF THE CARD ────────────────────────
   *
   * Reported from a screenshot: "Successful", the date and the reference all ran to the card edge
   * and the reference's copy icon was half cut off.
   *
   * The cause was here rather than in the component. `revealRow` is `space-between`, which
   * distributes FREE space — and with neither child carrying a flex constraint, each was laid out
   * at its full intrinsic width. Once the two together exceeded the row there was no free space to
   * distribute and nothing to say which child should give way, so the value block simply overflowed
   * past the card's padding.
   *
   * The three rules that fix it, and why each is needed:
   *
   *   `revealLabel`      `flexShrink: 0` — the label is two or three words and identifies the row.
   *                      A shrinking label is how "Reference" becomes "Refere…".
   *   `revealValueWrap`  `flex: 1` + `minWidth: 0` — takes exactly the width the label leaves, and
   *                      `minWidth: 0` is what actually permits it to be narrower than its content
   *                      (without it a flex child refuses to go below its intrinsic size).
   *                      `justifyContent: 'flex-end'` keeps a short value hard right, which is what
   *                      `space-between` was achieving before.
   *   `revealValue`      `flexShrink: 1` + `textAlign: 'right'` — the text is the only thing that
   *                      gives way, and it wraps inside the card rather than being clipped.
   *
   * Deliberately NOT a smaller font size. Shrinking the type would hide the symptom by making the
   * reference harder to read, on the row whose whole purpose is being read and quoted accurately.
   */
  revealRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    // Keeps the label and a wrapped value from touching once the value takes the remaining width.
    gap: 12,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  revealLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, flexShrink: 0 },
  /* The stacked variant — label and copy button on one line, value on its own lines beneath. */
  revealStack: { paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, gap: 4 },
  revealStackHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  revealStackLine: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 14.5,
    lineHeight: 20,
    textAlign: 'left',
  },
  revealValueWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 10,
  },
  revealValue: {
    fontFamily: 'Outfit_600SemiBold',
    fontSize: 15,
    flexShrink: 1,
    textAlign: 'right',
  },
  revealCopy: { flexShrink: 0 },
  revealNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17, marginTop: 10 },

  balanceCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  balanceLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  balanceValue:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 26, marginTop: 2 },
  statusPill: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8 },
  statusText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10, letterSpacing: 0.6 },

  actionRow: { flexDirection: 'row', gap: 12 },
  halfBtn: { flex: 1 },
  settingsLink: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 6 },
  settingsLinkText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },

  chips: { flexDirection: 'row', gap: 8 },
  chip: { flex: 1, paddingVertical: 9, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center' },
  chipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },

  fxCard: { padding: 14, borderWidth: StyleSheet.hairlineWidth, gap: 8 },
  fxRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  fxLine: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  fxDivider: { height: StyleSheet.hairlineWidth },
  fxMuted: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  fxValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  fxReceive:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  fxNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17 },
  fxError: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },

  notice: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 13 },
  noticeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, flex: 1, lineHeight: 18 },

  rows: { borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  transactionRow: { alignItems: 'flex-start' },
  transactionTitle: { lineHeight: 20 },
  transactionAmount: { flexShrink: 0, marginTop: 1, textAlign: 'right' },
  /**
   * The hero amount on a single transaction's receipt.
   *
   * `PlusJakartaSans_700Bold`, matching `balanceValue` above and NOT the display face used for
   * headings. Outfit has no naira glyph, so Android substitutes it and draws a bar through the
   * amount — which is what "the amount looks crossed out" was. A card can be NGN
   * (`card_transactions.currency` is USD | NGN), so this style really can print a ₦.
   * `transferRailAndGlyphs.test.ts` sweeps every money style for exactly this.
   */
  transactionDetailAmount: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 30,
    letterSpacing: -0.6,
    marginTop: 4,
  },
  rowIcon: { width: 36, height: 36, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  rowLabelLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  rowBadge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5 },
  rowBadgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 9, letterSpacing: 0.5 },
  rowHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 16, marginTop: 2 },

  pinExplain: {
    flexDirection: 'row',
    gap: 12,
    padding: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'flex-start',
  },
  explain: { padding: 14, borderWidth: StyleSheet.hairlineWidth },
  explainText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 18 },

  pinExplainTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 14.5 },
  pinExplainBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18, marginTop: 3 },

  limitCard: { padding: 16, borderWidth: StyleSheet.hairlineWidth, gap: 6 },
  limitLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  limitHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 16, marginBottom: 4 },

  emptyCard: {
    padding: 22,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    gap: 8,
  },
  emptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15, marginTop: 4 },
  emptyBody: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12.5,
    lineHeight: 18,
    textAlign: 'center',
  },

  revokeBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9,
    borderWidth: 1.5,
  },
  revokeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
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
export default function CardDetailScreenRoute() {
  return <CardDetailScreen key={useScreenInstance(CARD_SECTION_ROUTES)} />;
}
