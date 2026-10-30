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
import { Feather, FontAwesome5 } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import * as Clipboard from 'expo-clipboard';
import { MenuIcon } from '@/components/MenuList';
import { OptionSheet } from '@/components/OptionSheet';
import { downloadAndShare } from '@/lib/fileShare';
import { appAlert } from '@/lib/appDialog';
import { STATEMENT_PRESETS, lagosToday, presetRange, type StatementPresetId } from '@workspace/statement-period';
import { useColors } from '@/hooks/useColors';
import { api, ApiError, newIdempotencyKey } from '@/lib/api';
import { describePinWeakness } from '@/lib/pinPolicy';
import { Banner } from '@/components/StateViews';
import { CardItem } from '@/components/CardItem';
import { AppDialog, type DialogAction, type DialogTone } from '@/components/AppDialog';
import { PinStepUp } from '@/components/PinStepUp';
import { CurrencyInput } from '@/components/CurrencyInput';
import { Button } from '@/components/Button';
import { CardFundResult, type CardFundOutcome } from '@/components/CardFundResult';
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

type Mode =
  | 'detail'
  | 'fund'
  | 'fund-pin'
  | 'withdraw'
  | 'withdraw-pin'
  | 'controls-pin'
  | 'reveal-pin'
  | 'settings'
  | 'card-pin'
  | 'card-controls'
  | 'merchants'
  | 'transactions'
  | 'transaction-detail'
  | 'terminate-pin';

type CardPinStep = 'enter' | 'confirm' | 'authorise';

function groupPan(pan?: string | null): string {
  const digits = (pan ?? '').replace(/\s+/g, '');
  return digits ? digits.replace(/(.{4})/g, '$1 ').trim() : '';
}

function CardDetailScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { cardId, intent } = useLocalSearchParams<{ cardId: string; intent?: string }>();
  // Card activity is stated on the card's own statement, never on the account statement.
  const [statementOpen, setStatementOpen] = useState(false);
  const [statementBusy, setStatementBusy] = useState(false);
  const downloadCardStatement = async (preset: StatementPresetId) => {
    setStatementOpen(false);
    const range = presetRange(preset, lagosToday());
    if (!range || !cardId) return;
    setStatementBusy(true);
    try {
      const result = await downloadAndShare({
        path: `/api/cards/${encodeURIComponent(String(cardId))}/statement.pdf?startDate=${range.startDate}&endDate=${range.endDate}`,
        fallbackName: `PulsePay-Card-Statement-${range.startDate}-to-${range.endDate}.pdf`,
        expectPdf: true,
        dialogTitle: 'Save or share your card statement',
      });
      if (!result.ok) appAlert('Could not get your card statement', result.message);
    } finally {
      setStatementBusy(false);
    }
  };

  const [mode, setMode] = useState<Mode>('detail');
  const [fundOutcome, setFundOutcome] = useState<CardFundOutcome | null>(null);
  const [selectedTxId, setSelectedTxId] = useState<number | null>(null);
  const [fundAmount, setFundAmount] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [pinError, setPinError] = useState('');
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState<CardReveal | null>(null);
  const [actionError, setActionError] = useState('');
  const [dialog, setDialog] = useState<{
    tone?: DialogTone;
    title: string;
    message?: string | null;
    actions?: DialogAction[];
  } | null>(null);

  const [cardPinStep, setCardPinStep] = useState<CardPinStep>('enter');
  const [newCardPin, setNewCardPin] = useState('');
  const [cardPinError, setCardPinError] = useState('');
  const [cardPinWarning, setCardPinWarning] = useState('');

  const [limitInput, setLimitInput] = useState('');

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

  const fxQ = useQuery({
    queryKey: ['cards-fx'],
    queryFn: () => api.get<CardFx>('/api/cards/fx'),
    enabled: (mode === 'fund' || mode === 'fund-pin') && isUsd,
    staleTime: 0,
  });

  const tapToPayEligible = isUsd || card?.tapToPayEligible === true;
  const walletProvisioningQ = useQuery({
    queryKey: ['cards-wallet-provisioning'],
    queryFn: () => api.get<{ enabled: boolean }>('/api/cards/wallet-provisioning'),
    enabled: tapToPayEligible,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const walletProvisioningOn = tapToPayEligible && walletProvisioningQ.data?.enabled === true;
  const walletName = Platform.OS === 'ios' ? 'Apple Wallet' : 'Google Wallet';
  const payName = Platform.OS === 'ios' ? 'Apple Pay' : 'Google Pay';

  const fundNgn = parseFloat(fundAmount);
  const fundPreview = useMemo(() => computeFundPreview(fxQ.data, fundNgn), [fxQ.data, fundNgn]);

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

      if (result?.code === 'FUNDING_CONFIRMING') {
        setDialog({
          tone: 'info',
          title: 'Funding in progress',
          message:
            `Your ${formatCardAmount(fundNgn, 'NGN')} funding is being confirmed. Your card ` +
            'balance is unchanged for now — please do not repeat this funding. Contact support ' +
            'for an update.',
          actions: [{ label: 'Done' }],
        });
        return;
      }

      // The success tick, the way a bank transfer confirms, instead of only a vibration.
      const scheme = String(card?.cardType ?? '').trim().toUpperCase();
      setFundOutcome({
        status: 'success',
        amountNgn: fundNgn,
        amountUsd: isUsd ? fundPreview?.amountUsd ?? null : null,
        rate: isUsd ? fxQ.data?.effectiveRate ?? null : null,
        currency: isUsd ? 'USD' : 'NGN',
        last4: (card?.maskedNumber ?? '').replace(/\D/g, '').slice(-4) || '••••',
        network: scheme === 'VISA' || scheme === 'MASTERCARD' || scheme === 'VERVE' ? scheme : null,
        at: new Date(),
      });
    } catch (err: any) {
      if (handlePinFailure(err)) return;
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
          ...(pin ? { pin } : {}),
          ...(biometricAuthorization ? { biometricAuthorization } : {}),
        },
        { idempotencyKey: newIdempotencyKey() },
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await refreshCard();
      setWithdrawAmount('');
      setMode('detail');

      const naira =
        typeof result?.amountNgn === 'number' ? formatCardAmount(result.amountNgn, 'NGN') : null;
      setDialog(
        result?.pending
          ? {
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
      const message = toUserMessage(err, 'card');
      setActionError(message);
      if (pin || biometricAuthorization) setPinError(message);
    } finally {
      setBusy(false);
    }
  };

  const confirmFreeze = () => {
    if (!card) return;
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
        { label: 'Cancel', quiet: true },
        { label: 'Freeze card', onPress: () => void toggleFreeze() },
      ],
    });
  };

  const toggleFreeze = async () => {
    if (!card) return;
    const freezing = !isFrozen;
    const previous = card.status;

    setBusy(true);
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

      const settled = await waitForFreezeToSettle(freezing);
      if (!settled) {
        setMode('detail');
        return;
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setMode('detail');
    } catch (err: any) {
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

  const waitForFreezeToSettle = async (freezing: boolean): Promise<boolean> => {
    const target = freezing ? 'frozen' : 'active';
    const pending = freezing ? 'freeze_pending' : 'unfreeze_pending';
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const list = queryClient.getQueryData<Card[]>(['cards']) ?? [];
      const current = list.find((c) => c.cardId === cardId);
      if (current && current.status !== pending) {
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
      if (!handlePinFailure(err)) setActionError(toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  const merchantsQ = useQuery({
    queryKey: ['card-merchants', cardId],
    queryFn: () => api.get<MerchantToken[]>(`/api/cards/${cardId}/merchant-tokens`),
    enabled: mode === 'merchants' && !!cardId,
    staleTime: 30_000,
    retry: false,
  });

  const txQ = useQuery({
    queryKey: ['card-transactions', cardId],
    queryFn: () => api.get<CardTransaction[]>(`/api/cards/${cardId}/transactions`),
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

  const withdrawAmountAcceptable =
    Number.isFinite(withdrawAmountNum) &&
    withdrawAmountNum > 0 &&
    withdrawAmountNum <= balance &&
    withdrawPreview.data?.meetsMinimum !== false;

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
  const cardUsable = Boolean(card) && !isFrozen && !cardTransitioning && card?.status !== 'terminated';

  const fundIntentApplied = useRef(false);
  const landedMode = useRef<Mode | null>(null);
  const moneyIntent = intent === 'fund' || intent === 'withdraw' ? intent : null;
  const viewIntent = ((): Mode | null => {
    switch (intent) {
      case 'transactions':
      case 'card-controls':
      case 'settings':
        return intent;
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

  const isPinStep =
    mode.endsWith('-pin') && !(mode === 'card-pin' && cardPinStep !== 'authorise');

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
    if (mode === 'controls-pin') { setPendingControls(null); setMode('card-controls'); return; }
    if (mode === 'detail') { router.back(); return; }
    if (landedMode.current && mode === landedMode.current) { router.back(); return; }
    if (mode === 'card-pin' && cardPinStep === 'authorise') { setCardPinStep('confirm'); setCardPinError(''); return; }
    if (mode === 'card-pin' && cardPinStep === 'confirm') { setCardPinStep('enter'); setCardPinError(''); return; }
    if (mode === 'card-pin') {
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
    if (mode === 'transaction-detail') { setSelectedTxId(null); setMode('transactions'); return; }
    if (mode === 'card-controls' || mode === 'merchants' || mode === 'terminate-pin') {
      setMode('settings');
      return;
    }
    setMode('detail');
  };

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (mode === 'detail') return false;
      goBack();
      return true;
    });
    return () => sub.remove();
  }, [mode, cardPinStep, newCardPin]);


  if (fundOutcome) {
    return <CardFundResult outcome={fundOutcome} onDone={() => setFundOutcome(null)} />;
  }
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

      {}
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
          <ActivityIndicator color={colors.primary} style={{ marginTop: 40 }} />
        ) : !card ? (
          <Text style={[styles.notFound, { color: colors.mutedForeground }]}>Card not found.</Text>
        ) : (
          <>
            {}
            {mode === 'detail' && (
              <>
                <CardItem card={card} reveal={reveal} />

                {}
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
                    {}
                    {}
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
                  </View>
                )}

                {}
                {walletProvisioningOn && (
                  <View style={[styles.revealCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <View
                        style={[styles.payMark, { borderColor: colors.border }]}
                        accessibilityLabel={payName}
                        testID="wallet-pay-mark"
                      >
                        {/* The brand's own mark, black on white, as wallet buttons are drawn. */}
                        <FontAwesome5 brand name={Platform.OS === 'ios' ? 'apple-pay' : 'google-pay'} size={30} color="#000000" />
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: '600' }}>Add to {payName}</Text>
                        <Text style={{ color: colors.mutedForeground, fontSize: 13, marginTop: 2 }}>
                          Add this card to {walletName} to pay in stores and apps.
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
                          `Open ${walletName} and tap + to add a card.`,
                          'Enter your card details. Tap “View Card Details” above to copy them.',
                          'If asked for a billing ZIP, use the one in your card details.',
                          'Enter the verification code we send you by SMS or email.',
                        ].map((stepText, i) => (
                          <View key={i} style={{ flexDirection: 'row', gap: 10 }}>
                            <View style={{ width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', backgroundColor: `${colors.primary}1F`, marginTop: 1 }}>
                              <Text style={{ color: colors.primary, fontSize: 12, fontWeight: '700' }}>{i + 1}</Text>
                            </View>
                            <Text style={{ flex: 1, color: colors.foreground, fontSize: 13, lineHeight: 19 }}>{stepText}</Text>
                          </View>
                        ))}
                        <Text style={[styles.revealNote, { color: colors.mutedForeground }]}>
                          Your card details are shown only after you enter your PIN.
                        </Text>
                      </View>
                    )}
                  </View>
                )}

                {}
                <View style={[styles.balanceCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                  <View>
                    <Text style={[styles.balanceLabel, { color: colors.mutedForeground }]}>Card Balance</Text>
                    <Text style={[styles.balanceValue, { color: colors.foreground }]}>
                      {formatCardAmount(balance, card.currency)}
                    </Text>
                  </View>
                  {}
                  <View
                    style={[styles.statusPill, { backgroundColor: stateTone.surface }]}
                  >
                    <Text style={[styles.statusText, { color: stateTone.fg }]}>
                      {(card.stateLabel ?? card.status.replace(/_/g, ' ')).toUpperCase()}
                    </Text>
                  </View>
                </View>

                {}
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
                    {}

                    {}
                    {}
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

                    {}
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

            {}
            {mode === 'fund' && (
              <>
                <Text style={[styles.h2, { color: colors.foreground }]}>Fund Card</Text>
                <Text style={[styles.subtle, { color: colors.mutedForeground }]}>•••• {last4}</Text>

                {}
                <View style={styles.field}>
                  <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>Amount</Text>
                  <CurrencyInput
                    placeholder="e.g. 5,000"
                    value={fundAmount}
                    onChangeValue={(v) => { setFundAmount(v); setActionError(''); }}
                    testID="card-fund-amount"
                  />
                </View>

                {}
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

                {}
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

                {}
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

            {}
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

            {}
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

            {}
            {mode === 'withdraw' && (
              <>
                <Text style={[styles.h2, { color: colors.foreground }]}>Withdraw to Wallet</Text>
                <Text style={[styles.subtle, { color: colors.mutedForeground }]}>
                  Available: {formatCardAmount(balance, card.currency)}
                </Text>

                {}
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

                {}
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

                {}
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

                {}
                {withdrawPreview.data?.withdrawalPending ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.warning}14`, borderRadius: 14 }]}>
                    <Feather name="clock" size={15} color={colors.warning} />
                    <Text style={[styles.noticeText, { color: colors.warning }]}>
                      A withdrawal from this card is still being confirmed. You can start another once it completes.
                    </Text>
                  </View>
                ) : null}

                {}
                <Text style={[styles.fxNote, { color: colors.mutedForeground }]}>
                  This moves money from your card back to your PulsePay wallet.
                </Text>

                {actionError ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
                    <Feather name="alert-circle" size={15} color={colors.destructive} />
                    <Text style={[styles.noticeText, { color: colors.destructive }]}>{actionError}</Text>
                  </View>
                ) : null}

                {}
                <Button
                  title="Continue"
                  variant="outline"
                  size="lg"
                  disabled={!withdrawAmountAcceptable}
                  onPress={() => {
                    const amount = parseFloat(withdrawAmount);
                    if (!Number.isFinite(amount) || amount <= 0) {
                      setActionError('Enter a valid amount.');
                      return;
                    }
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

            {}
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

            {}
            {mode === 'withdraw-pin' && (
              <PinStepUp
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

            {}
            {mode === 'settings' && (
              <>
                <Text style={[styles.h2, { color: colors.foreground }]}>Card Settings</Text>
                <Text style={[styles.subtle, { color: colors.mutedForeground }]}>
                  •••• {last4} · {(card.currency ?? 'USD').toUpperCase()}
                </Text>

                <View style={[styles.rows, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                  {}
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
                  {}
                  {card.issuerHoldsPin === false ? null : (
                    <SettingsRow
                      icon="key"
                      label="Card PIN"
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
                    hint="Limits and switches PulsePay applies to this card"
                    onPress={() => {
                      setLimitInput(
                        card.spendingLimitUsd === null || card.spendingLimitUsd === undefined
                          ? ''
                          : String(card.spendingLimitUsd),
                      );
                      setActionError('');
                      setMode('card-controls');
                    }}
                  />
                  {}
                  {card.supportsMerchantTokens === false ? null : (
                    <SettingsRow
                      icon="link-2"
                      label="Connected Subscriptions"
                      hint="Manage & revoke merchant billing access"
                      onPress={() => { setActionError(''); setMode('merchants'); }}
                    />
                  )}
                  <SettingsRow
                    icon="file-text"
                    label="Card Statement"
                    hint={statementBusy ? 'Preparing your statement…' : 'Download this card\'s transactions as a PDF'}
                    onPress={() => setStatementOpen(true)}
                    disabled={statementBusy}
                  />
                  <OptionSheet
                    visible={statementOpen}
                    onDismiss={() => setStatementOpen(false)}
                    title="Card statement"
                    subtitle="Choose the period to include"
                    options={STATEMENT_PRESETS.filter((p) => p.id !== 'custom').map((p) => ({
                      key: p.id,
                      icon: 'calendar',
                      label: p.label,
                      onPress: () => void downloadCardStatement(p.id),
                    }))}
                    testID="card-statement-sheet"
                  />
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

            {}
            {mode === 'card-pin' && (
              <>
                {}
                <Text style={[styles.pinExplainBody, { color: colors.mutedForeground, marginBottom: 14 }]}>
                  {card.issuerHoldsPin === false
                    ? "This PIN secures card actions inside PulsePay. This card type isn't used at ATMs or card terminals."
                    : 'This PIN is for shops, POS and ATMs — not for moving money.'}
                </Text>

                {}
                {cardPinWarning && cardPinStep !== 'enter' ? (
                  <Banner tone="warning" message={cardPinWarning} />
                ) : null}

                {cardPinStep === 'authorise' ? (
                  <PinStepUp
                    title="Now confirm with your transaction PIN"
                    summary={`Set the card PIN for your card ending ${last4}.`}
                    note="Your transaction PIN authorises the change. The card PIN you just chose is what you'll use at ATMs and POS."
                    onComplete={submitCardPin}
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
                        setCardPinWarning(describePinWeakness(pin) ?? '');
                        setCardPinError('');
                        setCardPinStep('confirm');
                        return;
                      }
                      if (pin !== newCardPin) {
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

            {}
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
                  {}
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

            {}
            {mode === 'merchants' && (
              <>
                <Text style={[styles.h2, { color: colors.foreground }]}>Connected Subscriptions</Text>
                <Text style={[styles.subtle, { color: colors.mutedForeground }]}>
                  •••• {last4} · {(card.currency ?? 'USD').toUpperCase()} card
                </Text>

                {}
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
                        <MenuIcon name="repeat" />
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

            {}
            {mode === 'transactions' && (
              <>
                {txQ.isLoading ? (
                  <View style={{ paddingVertical: 28, alignItems: 'center' }}>
                    <ActivityIndicator color={colors.primary} />
                  </View>
                ) : txQ.isError ? (
                  <Banner tone="error" message={toUserMessage(txQ.error)} />
                ) : (txQ.data?.length ?? 0) === 0 ? (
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
                      const ownOp = ownOperationLabel(tx);
                      const ownOperationColor =
                        ownOp?.icon === 'arrow-down-left'
                          ? colors.credit
                          : ownOp?.icon === 'arrow-up-right'
                            ? colors.destructive
                            : colors.mutedForeground;
                      const location = merchantLocation(tx);
                      const amount = Number(tx.amount);
                      const incoming = tx.type === 'CREDIT' || tx.status === 'REVERSED';
                      const settled = tx.status === 'SUCCESS';
                      return (
                        <TouchableOpacity
                          key={tx.id}
                          activeOpacity={0.7}
                          onPress={() => {
                            setSelectedTxId(tx.id);
                            setMode('transaction-detail');
                          }}
                          accessibilityRole="button"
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
                          {}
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
                            <MerchantMark merchant={tx.merchant} title={title} size={40} network={card?.cardType} />
                          )}
                          {}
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

            {}
            {mode === 'transaction-detail' && (
              <CardTransactionDetail
                tx={(txQ.data ?? []).find((t) => t.id === selectedTxId) ?? null}
                network={card?.cardType}
                onBack={goBack}
              />
            )}

            {}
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
      <MenuIcon name={icon} />
      {}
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
      <MenuIcon name={icon} tone={destructive ? 'destructive' : 'default'} />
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

function CardTransactionDetail({
  tx,
  network,
  onBack,
}: {
  tx: CardTransaction | null;
  /** The paying card's network, shown when the merchant has no logo. */
  network?: string | null;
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

  const reference =
    tx.providerReference?.trim() ||
    tx.providerTransactionId?.trim() ||
    tx.providerRef?.trim() ||
    '';

  const when = tx.createdAt ? new Date(tx.createdAt) : null;
  const merchantName = tx.merchant?.label?.trim() || tx.merchantName?.trim() || '';

  return (
    <>
      {}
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
          <MerchantMark merchant={tx.merchant} title={title} size={52} network={network} />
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
        {}
        <RevealRow label="Status" value={settled ? 'Successful' : tx.status} />
        {}
        <RevealRow label="Date" value={formatReadableDate(when)} />
        {}
        <RevealRow label="Time" value={formatReadableTime(when)} />
        {merchantName ? <RevealRow label="Merchant" value={merchantName} /> : null}
        {location ? <RevealRow label="Location" value={location} /> : null}
        {}
        {}
        {tx.merchantMcc?.trim() ? (
          <RevealRow label="Category code" value={tx.merchantMcc.trim()} />
        ) : null}
        {tx.isRecurring ? <RevealRow label="Recurring" value="Part of a subscription" /> : null}
        {}
        {reference ? <RevealRow label="Reference" value={reference} copyable /> : null}
        {}
      </View>
    </>
  );
}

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
        {}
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
        {}
        <Text style={[styles.revealValue, { color: colors.foreground }]} selectable>
          {shown}
        </Text>
        {copyable && toCopy ? (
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
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  transactionHeaderTitle: {
    flex: 1,
    paddingHorizontal: 8,
    textAlign: 'center',
    fontSize: 15.5,
    lineHeight: 20,
  },
  content: { padding: 20, gap: 14 },
  pinStepContent: { flexGrow: 1, padding: 0, paddingBottom: 0, gap: 0 },
  h2: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 21, letterSpacing: 0 },
  field: { gap: 6 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
  subtle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: -8 },
  notFound: { textAlign: 'center', marginTop: 40, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 },

  revealToggle: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  revealToggleText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  revealCard: { padding: 14, borderWidth: StyleSheet.hairlineWidth },
  revealRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  revealLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, flexShrink: 0 },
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
    fontFamily: 'PlusJakartaSans_600SemiBold',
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
  transactionDetailAmount: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 30,
    letterSpacing: 0,
    marginTop: 4,
  },
  payMark: { width: 52, height: 36, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, backgroundColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center' },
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

  pinExplainTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  pinExplainBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18, marginTop: 3 },

  limitCard: { padding: 16, borderWidth: StyleSheet.hairlineWidth, gap: 6 },
  limitLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  limitHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 16, marginBottom: 4 },

  emptyCard: {
    padding: 22,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    gap: 8,
  },
  emptyTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 4 },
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

export default function CardDetailScreenRoute() {
  return <CardDetailScreen key={useScreenInstance(CARD_SECTION_ROUTES)} />;
}
