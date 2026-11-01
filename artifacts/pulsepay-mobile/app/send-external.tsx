import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Feather, MaterialCommunityIcons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { api, formatNaira, newIdempotencyKey, parseAmount } from '@/lib/api';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';
import { groupAmountInput, sanitiseAmountInput } from '@workspace/money-rules';
import { amountToWords } from '@workspace/statement-period';
import { normaliseBankName } from '@workspace/nigeria';
import { ReducedLimitBanner } from '@/components/ReducedLimitBanner';
import { Banner } from '@/components/StateViews';
import { useMoneyError, type MoneyErrorView } from '@/hooks/useMoneyError';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { useClipboardAccountSuggestion } from '@/hooks/useClipboardAccountSuggestion';
import { formatAccountForDisplay } from '@/lib/clipboardAccount';
import { toUserMessage } from '@/lib/errors';
import {
  filterBanks,
  popularBanks,
  isInternalBeneficiary,
  matchBeneficiaries,
  maskAccountForDisplay,
  recipientInitials,
  recipientShortName,
  validateTransferAmount,
  type Beneficiary,
} from '@/lib/transferLogic';
import { ReceiptCard } from '@/components/ReceiptCard';
import { BankLogo } from '@/components/CounterpartyLogo';
import { SuccessHeader } from '@/components/SuccessHeader';
import { ViewFullReceipt } from '@/components/FullReceipt';
import { ShareReceipt } from '@/components/ShareReceipt';
import { useReceiptOwner } from '@/hooks/useReceiptOwner';
import { buildTransferReceipt, type TransferReceiptPayload } from '@/lib/receiptFromTransaction';
import type { ReceiptData } from '@/lib/receipt';
import type { Bank, Wallet } from '@/lib/types';
import { useScreenInstance } from '@/hooks/useScreenInstance';

type Step = 'form' | 'success' | 'pending' | 'outcome';

const AMOUNT_PRESETS = [1000, 5000, 10000] as const;

function SendExternalScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyPin } = useAuth();
  const prefill = useLocalSearchParams<{
    account?: string;
    bank?: string;
    bankName?: string;
    name?: string;
  }>();

  const [step, setStep] = useState<Step>('form');
  const [transferReceipt, setTransferReceipt] = useState<ReceiptData | null>(null);
  const receiptRef = useRef<View>(null);
  const receiptOwner = useReceiptOwner();
  const [bankCode, setBankCode] = useState(prefill.bank ?? '');
  const [bankName, setBankName] = useState(prefill.bankName ?? '');
  const [accountNumber, setAccountNumber] = useState((prefill.account ?? '').replace(/\D/g, '').slice(0, 10));
  const [accountName, setAccountName] = useState(prefill.name ?? '');
  const [amount, setAmount] = useState('');
  const [narration, setNarration] = useState('');
  const [verifyLoading, setVerifyLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [pinError, setPinError] = useState('');
  const [showBankPicker, setShowBankPicker] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [outcome, setOutcome] = useState<MoneyErrorView | null>(null);
  const [verifyFailed, setVerifyFailed] = useState(false);
  const [resolveError, setResolveError] = useState('');
  const [internalOffer, setInternalOffer] = useState<string | null>(null);
  const [needsBank, setNeedsBank] = useState(false);
  const describeError = useMoneyError('transfer');

  const resolveRequestToken = useRef<string>('');

  /*
   * Read only while the form is on screen.
   *
   * `step === 'form'` keeps the clipboard untouched during review and PIN entry — there is nothing to
   * offer there, and an iOS paste banner appearing over a PIN screen would be alarming for no reason.
   */
  const ownAccount = useAccountNumber();
  const clipboardAccount = useClipboardAccountSuggestion({
    current: accountNumber,
    ownAccountNumber: ownAccount.accountNumber,
    enabled: step === 'form',
  });

  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);

  const banksQ = useQuery({
    queryKey: ['banks'],
    queryFn: () => api.get<Bank[]>('/api/transfers/banks'),
    staleTime: 60 * 60 * 1000,
    retry: 2,
  });

  const banks = banksQ.data ?? [];

  // "Repeat transaction" knows the bank's name but not its code; pick the code once the list loads.
  useEffect(() => {
    if (bankCode || !bankName || banks.length === 0) return;
    const key = normaliseBankName(bankName);
    const match = banks.find((b) => normaliseBankName(b.name) === key);
    if (match) setBankCode(match.code);
  }, [banks, bankCode, bankName]);
  const [bankQuery, setBankQuery] = useState('');
  const filteredBanks = filterBanks(banks, bankQuery);
  const popular = bankQuery.trim() ? [] : popularBanks(banks);

  const beneficiariesQ = useQuery({
    queryKey: ['beneficiaries'],
    queryFn: () => api.get<Beneficiary[]>('/api/transfers/beneficiaries'),
    staleTime: 5 * 60 * 1000,
  });
  const recentRecipients: Beneficiary[] = useMemo(() => {
    const seen = new Set<string>();
    const out: Beneficiary[] = [];
    for (const b of beneficiariesQ.data ?? []) {
      if (isInternalBeneficiary(b)) continue;
      const key = `${b.recipientAccountNumber}:${b.recipientBankCode}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(b);
      if (out.length === 8) break;
    }
    return out;
  }, [beneficiariesQ.data]);
  const beneficiaryMatches =
    accountName || internalOffer || bankCode ? [] : matchBeneficiaries(beneficiariesQ.data ?? [], accountNumber);

  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<Wallet>('/api/wallet'),
    staleTime: 30 * 1000,
  });
  const availableBalance = parseAmount(walletQ.data?.balance);

  const quotedAmount = parseAmount(amount);
  const feeQuoteQ = useQuery({
    queryKey: ['transfer-fee-preview', quotedAmount],
    queryFn: () =>
      api.get<{ fee: number; total: number; minimumTransferNgn: number; belowMinimum: boolean }>(
        `/api/pricing/fee-preview?amount=${encodeURIComponent(String(quotedAmount))}`,
      ),
    enabled: typeof quotedAmount === 'number' && quotedAmount > 0,
    staleTime: 0,
    retry: 1,
  });
  const feeQuote = feeQuoteQ.data ?? null;

  const amountWords = amountToWords(parseAmount(amount));

  const parsedAmount = parseFloat(amount || '0');
  const ctaReady =
    !!accountName && !!bankCode && !internalOffer && Number.isFinite(parsedAmount) && parsedAmount > 0;

  const pickBeneficiary = (b: Beneficiary) => {
    setAccountNumber(b.recipientAccountNumber);
    setBankCode(b.recipientBankCode);
    setBankName(b.recipientBankName);
    setAccountName(b.recipientAccountName);
    setShowBankPicker(false);
    setBankQuery('');
  };

  const resolveAccount = async () => {
    if (accountNumber.length !== 10) return;
    const token = `${accountNumber}|${bankCode}`;
    resolveRequestToken.current = token;
    setVerifyLoading(true);
    setAccountName('');
    setVerifyFailed(false);
    setResolveError('');
    setInternalOffer(null);
    setNeedsBank(false);
    try {
      const res = await api.post<{
        resolved?: boolean;
        isInternal?: boolean;
        isSelf?: boolean;
        accountName?: string;
        bankName?: string | null;
        needsBank?: boolean;
        message?: string;
      }>('/api/transfers/resolve-account', {
        accountNumber,
        ...(bankCode ? { bankCode } : {}),
      });

      if (resolveRequestToken.current !== token) return;

      if (res.needsBank) {
        setNeedsBank(true);
        return;
      }

      if (res.resolved && res.isInternal) {
        setInternalOffer(
          res.isSelf
            ? 'This is your own PulsePay account.'
            : 'This is a PulsePay account — send it instantly within PulsePay instead?',
        );
        const internalName = String(res.accountName ?? '').trim();
        if (internalName) setAccountName(internalName);
        return;
      }
      if (res.resolved) {
        const name = String(res.accountName ?? '').trim();
        if (!name) {
          setResolveError(
            "We couldn't confirm this account name. Check the number and the bank, then try again.",
          );
          return;
        }
        setAccountName(name);
        if (res.bankName) setBankName(res.bankName);
        return;
      }
      setVerifyFailed(true);
    } catch (err: unknown) {
      if (resolveRequestToken.current !== token) return;
      setResolveError(toUserMessage(err, 'transfer'));
    } finally {
      if (resolveRequestToken.current === token) setVerifyLoading(false);
    }
  };

  useEffect(() => {
    if (accountNumber.length !== 10) {
      resolveRequestToken.current = '';
      setAccountName('');
      setVerifyFailed(false);
      setResolveError('');
      setInternalOffer(null);
      setNeedsBank(false);
      return;
    }
    const timer = setTimeout(() => {
      void resolveAccount();
    }, 500);
    return () => clearTimeout(timer);
  }, [accountNumber, bankCode]);

  const handleNext = () => {
    if (!bankCode || !accountNumber || !amount) {
      setError('Please fill in all fields');
      return;
    }
    if (!accountName) {
      setError('We could not confirm this account. Check the number and bank.');
      return;
    }
    if (feeQuoteQ.isError) {
      setError('We could not confirm the transfer fee just now. Check your connection and try again.');
      return;
    }
    if (!feeQuote) {
      setError('Confirming the fee — one moment.');
      return;
    }

    const amountCheck = validateTransferAmount(
      amount,
      availableBalance,
      feeQuote.minimumTransferNgn,
      feeQuote.fee,
    );
    if (!amountCheck.ok) {
      setError(amountCheck.message);
      return;
    }
    if (internalOffer) {
      setError('This is a PulsePay account — use "Send within PulsePay" above instead of a bank transfer.');
      return;
    }
    setError('');
    setPinError('');
    setIdempotencyKey(newIdempotencyKey());
    setReviewOpen(true);
  };

  const handlePin = async (pin?: string, biometricAuthorization?: string) => {
    setPinError('');
    setLoading(true);
    try {
      if (pin) {
        const pinCheck = await verifyPin(pin);
        if (!pinCheck.valid) {
          setPinError(pinCheck.message ?? 'Incorrect PIN');
          setLoading(false);
          return;
        }
      }
      const sent = await api.post<{
        success?: boolean;
        accepted?: boolean;
        status?: 'completed' | 'pending' | 'failed';
        outcome?: 'completed' | 'pending_confirmation' | 'failed';
        receipt?: TransferReceiptPayload;
      }>(
        '/api/transfers/external',
        {
          bankCode,
          ...(bankName ? { bankName } : {}),
          accountNumber,
          accountName,
          amount: parseFloat(amount),
          narration: narration || `Transfer to ${accountName}`,
          ...(pin ? { pin } : {}),
          ...(biometricAuthorization ? { biometricAuthorization } : {}),
        },
        { idempotencyKey: idempotencyKey ?? newIdempotencyKey() },
      );
      setReviewOpen(false);
      if (sent?.receipt) {
        setTransferReceipt(
          buildTransferReceipt(sent.receipt, receiptOwner, narration, {
            kind: 'bank',
            name: bankName,
            code: bankCode,
            logoUrl: banks.find((b) => b.code === bankCode)?.logoUrl ?? null,
          }),
        );
      }
      if (sent?.status === 'completed' && sent?.success === true) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        setStep('success');
      } else if (sent?.status === 'pending' || sent?.outcome === 'pending_confirmation') {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        setStep('pending');
      } else {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        setStep('pending');
      }
    } catch (err: unknown) {
      const view = describeError(err, { account: accountNumber });

      if (view.action === 'retry' || view.action === 'step-up') {
        setPinError(view.message);
      } else {
        setReviewOpen(false);
        setOutcome(view);
        setStep('outcome');
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setLoading(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Bank Transfer</Text>
        <View style={{ width: 32 }} />
      </View>

      {}
      {step === 'form' && accountName ? (
        <View
          style={[styles.beneHeader, { backgroundColor: colors.card, borderBottomColor: colors.border }]}
          testID="transfer-beneficiary-header"
        >
          <View
            style={[
              styles.beneHeaderAvatar,
              { backgroundColor: `${colors.primary}1F`, borderColor: colors.primary },
            ]}
          >
            <Text style={[styles.beneHeaderInitials, { color: colors.primary }]}>
              {recipientInitials(accountName)}
            </Text>
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={[styles.beneHeaderName, { color: colors.foreground }]} numberOfLines={1}>
              {accountName}
            </Text>
            <Text
              style={[styles.beneHeaderMeta, { color: colors.mutedForeground }]}
              numberOfLines={1}
            >
              {maskAccountForDisplay(accountNumber)}
            </Text>
          </View>
          {}
          {bankName ? <BankLogo name={bankName} code={bankCode} size={32} /> : null}
        </View>
      ) : null}

      {}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {step === 'form' && (
          <View style={styles.section}>
            <ReducedLimitBanner />
            {}
            {}
            {beneficiariesQ.isPending ? (
              <View style={styles.stripBlock} testID="transfer-recents-placeholder">
                <Text style={[styles.stripLabel, { color: colors.mutedForeground }]}>Recent</Text>
                <View style={styles.strip}>
                  {[0, 1, 2].map((i) => (
                    <View key={i} style={styles.stripItem}>
                      <View style={styles.stripAvatarWrap}>
                        <View style={[styles.stripAvatar, { backgroundColor: colors.muted, borderColor: colors.border }]} />
                      </View>
                      {}
                      <View style={[styles.stripNamePlaceholder, { backgroundColor: colors.muted }]} />
                      <View style={[styles.stripTagPlaceholder, { backgroundColor: colors.muted }]} />
                    </View>
                  ))}
                </View>
              </View>
            ) : recentRecipients.length > 0 ? (
              <View style={styles.stripBlock}>
                <Text style={[styles.stripLabel, { color: colors.mutedForeground }]}>Recent</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={styles.strip}
                >
                  {recentRecipients.map((b) => {
                    const active =
                      accountNumber === b.recipientAccountNumber && bankCode === b.recipientBankCode;
                    return (
                      <TouchableOpacity
                        key={`${b.recipientAccountNumber}:${b.recipientBankCode}`}
                        style={styles.stripItem}
                        onPress={() => pickBeneficiary(b)}
                        activeOpacity={0.75}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        accessibilityLabel={`${b.recipientAccountName}, ${b.recipientBankName}`}
                        testID={`transfer-recent-${b.recipientAccountNumber}`}
                      >
                        <View style={styles.stripAvatarWrap}>
                          {/* The recipient's bank logo, ringed when this is the chosen recipient. */}
                          <View
                            style={[
                              styles.stripAvatar,
                              { backgroundColor: colors.card, borderColor: active ? colors.primaryFill : colors.border },
                            ]}
                          >
                            <BankLogo name={b.recipientBankName} code={b.recipientBankCode} size={44} />
                          </View>
                        </View>
                        <Text
                          style={[
                            styles.stripName,
                            { color: active ? colors.primary : colors.foreground },
                          ]}
                          numberOfLines={1}
                        >
                          {recipientShortName(b.recipientAccountName)}
                        </Text>
                        {}
                        <Text style={[styles.stripTag, { color: colors.mutedForeground }]} numberOfLines={1}>
                          {maskAccountForDisplay(b.recipientAccountNumber)}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>
              </View>
            ) : null}

            {}
            <View
              style={[
                styles.smartBar,
                {
                  backgroundColor: colors.card,
                  borderColor: accountName
                    ? colors.success
                    : verifyFailed || resolveError
                      ? colors.warning
                      : colors.border,
                  borderRadius: 18,
                },
              ]}
            >
              <Text style={[styles.inputLabel, { color: colors.mutedForeground }]}>
                Recipient account number
              </Text>

              <View style={styles.smartRow}>
                <TextInput
                  value={accountNumber}
                  onChangeText={(t) => setAccountNumber(t.replace(/\D/g, '').slice(0, 10))}
                  placeholder="0000000000"
                  placeholderTextColor={colors.mutedForeground}
                  keyboardType="number-pad"
                  maxLength={10}
                  style={[styles.smartInput, { color: colors.foreground }]}
                  accessibilityLabel="Recipient account number"
                  testID="transfer-account-input"
                />
                {accountNumber.length > 0 && !verifyLoading ? (
                  <Pressable
                    onPress={() => setAccountNumber('')}
                    hitSlop={10}
                    accessibilityRole="button"
                    accessibilityLabel="Clear account number"
                  >
                    <Feather name="x-circle" size={18} color={colors.mutedForeground} />
                  </Pressable>
                ) : null}
              </View>

              {/*
                The number already on the clipboard, offered rather than filled in.

                Account numbers arrive in messages and get retyped digit by digit, which is the
                slowest step here and the only one where a typo pays a stranger. Tapping this fills
                the field and the name lookup then confirms the owner, exactly as if it had been
                typed — nothing is skipped.
              */}
              {clipboardAccount.suggestion ? (
                <View style={[styles.pasteRow, { borderTopColor: colors.border }]}>
                  <Pressable
                    onPress={() => {
                      setAccountNumber(clipboardAccount.suggestion!);
                      clipboardAccount.accept();
                    }}
                    style={styles.pasteTap}
                    accessibilityRole="button"
                    accessibilityLabel={`Use copied account number ${formatAccountForDisplay(clipboardAccount.suggestion)}`}
                    testID="transfer-clipboard-suggestion"
                  >
                    <Feather name="clipboard" size={14} color={colors.primary} />
                    <Text style={[styles.pasteText, { color: colors.foreground }]} numberOfLines={1}>
                      Use{' '}
                      <Text style={{ fontFamily: 'PlusJakartaSans_600SemiBold' }}>
                        {formatAccountForDisplay(clipboardAccount.suggestion)}
                      </Text>
                      {' '}from your clipboard
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={clipboardAccount.dismiss}
                    hitSlop={10}
                    accessibilityRole="button"
                    accessibilityLabel="Dismiss the copied account number"
                    testID="transfer-clipboard-dismiss"
                  >
                    <Feather name="x" size={16} color={colors.mutedForeground} />
                  </Pressable>
                </View>
              ) : null}

              {}
              <TouchableOpacity
                style={[styles.bankChip, { backgroundColor: colors.muted, borderColor: colors.border }]}
                onPress={() => setShowBankPicker(true)}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel={bankName ? `Bank: ${bankName}. Change` : 'Choose the recipient bank'}
                testID="transfer-bank-chip"
              >
                {/* The chosen bank's logo, as banking apps show it; a bank icon until one is chosen. */}
                {bankName ? (
                  <BankLogo name={bankName} code={bankCode} size={22} />
                ) : (
                  <MaterialCommunityIcons name="bank" size={15} color={colors.mutedForeground} />
                )}
                <Text
                  style={[
                    styles.bankChipText,
                    { color: bankName ? colors.foreground : colors.mutedForeground },
                  ]}
                  numberOfLines={1}
                >
                  {bankName || 'Choose bank'}
                </Text>
                <Feather name="chevron-down" size={15} color={colors.mutedForeground} />
              </TouchableOpacity>

              {}
              {verifyLoading ? (
                <View style={[styles.skeletonCard, { backgroundColor: colors.muted }]} testID="transfer-resolving">
                  <View style={[styles.skeletonDot, { backgroundColor: colors.border }]} />
                  <View style={{ flex: 1, gap: 6 }}>
                    <View style={[styles.skeletonLine, { backgroundColor: colors.border, width: '62%' }]} />
                    <View style={[styles.skeletonLine, { backgroundColor: colors.border, width: '38%', height: 8 }]} />
                  </View>
                  <ActivityIndicator size="small" color={colors.mutedForeground} />
                </View>
              ) : accountName && !internalOffer ? (
                <View
                  style={[styles.resolvedCard, { backgroundColor: colors.success }]}
                  testID="transfer-resolved"
                >
                  <Feather name="check-circle" size={17} color={colors.successForeground} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={[styles.resolvedName, { color: colors.successForeground }]}
                      numberOfLines={1}
                    >
                      {accountName}
                    </Text>
                    <Text
                      style={[styles.resolvedBank, { color: colors.successForeground }]}
                      numberOfLines={1}
                    >
                      {bankName || 'Verified account'}
                    </Text>
                  </View>
                </View>
              ) : null}
            </View>

            {}
            {beneficiaryMatches.length > 0 && (
              <View style={[styles.beneList, { borderColor: colors.border, borderRadius: colors.radius, backgroundColor: colors.card }]}>
                {beneficiaryMatches.map((b) => (
                  <TouchableOpacity
                    key={`${b.recipientAccountNumber}:${b.recipientBankCode}`}
                    style={[styles.beneItem, { borderBottomColor: colors.border }]}
                    onPress={() => pickBeneficiary(b)}
                  >
                    <BankLogo name={b.recipientBankName} code={b.recipientBankCode} size={30} />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={[styles.beneName, { color: colors.foreground }]} numberOfLines={1}>{b.recipientAccountName}</Text>
                      <Text style={[styles.beneMeta, { color: colors.mutedForeground }]} numberOfLines={1}>
                        {maskAccountForDisplay(b.recipientAccountNumber)} · {b.recipientBankName}
                      </Text>
                    </View>
                    <Feather name="corner-up-left" size={14} color={colors.mutedForeground} />
                  </TouchableOpacity>
                ))}
              </View>
            )}

            {}
            {verifyLoading ? null : resolveError ? (
              <View style={{ gap: 8 }}>
                <Banner tone="error" message={resolveError} />
                <Button title="Try again" variant="outline" onPress={() => void resolveAccount()} />
              </View>
            ) : internalOffer ? (
              <View style={{ gap: 8 }}>
                <Banner
                  tone="success"
                  title={accountName || 'PulsePay account'}
                  message={internalOffer}
                />
                <Button
                  title="Send within PulsePay"
                  onPress={() =>
                    router.replace({ pathname: '/send-internal', params: { account: accountNumber } })
                  }
                />
              </View>
            ) : verifyFailed ? (
              <Banner
                tone="warning"
                message="We could not confirm this account. Check the account number and the bank before continuing."
              />
            ) : needsBank ? (
              <Text style={[styles.hintText, { color: colors.mutedForeground }]}>
                Select the recipient's bank and we'll confirm the account name.
              </Text>
            ) : null}

            {}
            {}
            <View style={styles.amountSection}>
              <View style={styles.amountLabelRow}>
                <Text style={[styles.inputLabel, { color: colors.mutedForeground }]}>Amount</Text>
                {}
                {availableBalance !== null ? (
                  <Text style={[styles.amountAvailable, { color: colors.mutedForeground }]}>
                    Available {formatNaira(availableBalance)}
                  </Text>
                ) : null}
              </View>
              <View style={styles.amountRow}>
                <Text style={[styles.amountPrefix, { color: amount ? colors.foreground : colors.mutedForeground }]}>
                  ₦
                </Text>
                {}
                <TextInput
                  value={groupAmountInput(amount)}
                  onChangeText={(t) => { setAmount(sanitiseAmountInput(t)); setError(''); }}
                  placeholder="0.00"
                  placeholderTextColor={colors.mutedForeground}
                  keyboardType="decimal-pad"
                  style={[styles.amountInput, { color: colors.foreground }]}
                  accessibilityLabel="Amount to send"
                  accessibilityValue={amountWords ? { text: amountWords } : undefined}
                  testID="transfer-amount-input"
                />
              </View>
              <View style={[styles.amountRule, { backgroundColor: colors.border }]} />

              {}
              {amountWords ? (
                <Text
                  style={[styles.amountWords, { color: colors.mutedForeground }]}
                  numberOfLines={2}
                  testID="transfer-amount-words"
                >
                  {amountWords}
                </Text>
              ) : null}

              {}
              <View style={styles.pillRow}>
                {AMOUNT_PRESETS.map((preset) => {
                  const active = parseFloat(amount || '0') === preset;
                  const affordable = availableBalance === null || preset <= availableBalance;
                  return (
                    <TouchableOpacity
                      key={preset}
                      style={[
                        styles.pill,
                        {
                          backgroundColor: active ? colors.primary : colors.card,
                          borderColor: active ? colors.primary : colors.border,
                          opacity: affordable ? 1 : 0.45,
                        },
                      ]}
                      onPress={() => { setAmount(String(preset)); setError(''); }}
                      activeOpacity={0.8}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      testID={`transfer-preset-${preset}`}
                    >
                      <Text
                        style={[
                          styles.pillText,
                          { color: active ? colors.primaryForeground : colors.foreground },
                        ]}
                      >
                        ₦{preset.toLocaleString()}
                      </Text>
                    </TouchableOpacity>
                  );
                })}

                {availableBalance !== null && availableBalance > 0 ? (
                  <TouchableOpacity
                    style={[
                      styles.pill,
                      styles.pillBalance,
                      {
                        backgroundColor: `${colors.primary}14`,
                        borderColor: colors.primary,
                      },
                    ]}
                    onPress={() => {
                      setAmount(availableBalance.toFixed(2));
                      setError('');
                    }}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                    accessibilityLabel={`Use your full balance of ${formatNaira(availableBalance)}`}
                    testID="transfer-use-balance"
                  >
                    <Feather name="zap" size={12} color={colors.primary} />
                    <Text style={[styles.pillText, { color: colors.primary }]}>Use balance</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            </View>

            <FormInput
              label="Narration (optional)"
              placeholder="What's this for?"
              value={narration}
              onChangeText={setNarration}
              leftIcon={<Feather name="message-square" size={16} color={colors.mutedForeground} />}
            />

            {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
          </View>
        )}

        {step === 'outcome' && outcome && (
          <View style={styles.section}>
            <Banner
              tone={
                outcome.action === 'already-done'
                  ? 'success'
                  : outcome.mayHaveMoved
                    ? 'warning'
                    : 'error'
              }
              title={outcome.title}
              message={outcome.message}
            />

            {outcome.ctaLabel && outcome.onCta ? (
              <Button title={outcome.ctaLabel} onPress={outcome.onCta} size="lg" />
            ) : null}

            {}
            {outcome.mayHaveMoved ? (
              <Button
                title="Back to home"
                variant="outline"
                onPress={() => router.replace('/(tabs)')}
              />
            ) : (
              <Button
                title="Change the details"
                variant="ghost"
                onPress={() => {
                  setOutcome(null);
                  setIdempotencyKey(null);
                  setStep('form');
                }}
              />
            )}
          </View>
        )}

        {step === 'pending' && (
          <View style={styles.successContainer}>
            <SuccessHeader
              tone="pending"
              title="Being confirmed"
              subtitle="Your transfer is pending confirmation. Do not send it again — you can follow its status in your activity."
            />
            {transferReceipt ? (
              <>
                <ReceiptCard ref={receiptRef} data={transferReceipt} />
                <ViewFullReceipt receipt={transferReceipt} />
                <ShareReceipt receipt={transferReceipt} variant="link" />
              </>
            ) : null}
            <Button title="Done" onPress={() => router.replace('/(tabs)')} style={{ marginTop: 16 }} />
          </View>
        )}

        {step === 'success' && (
          <View style={styles.successContainer}>
            {}
            {}
            <SuccessHeader
              title="Transfer sent"
              subtitle={
                transferReceipt
                  ? null
                  : `${formatNaira(parseFloat(amount))} sent to ${accountName}`
              }
            />

            {transferReceipt ? (
              <>
                <ReceiptCard ref={receiptRef} data={transferReceipt} />
                {}
                <ViewFullReceipt receipt={transferReceipt} />
                <ShareReceipt receipt={transferReceipt} variant="link" />
              </>
            ) : null}
            <Button title="Done" onPress={() => router.replace('/(tabs)')} style={{ marginTop: 16 }} />
          </View>
        )}
      </ScrollView>

      {}
      {step === 'form' && (
        <View
          style={[
            styles.ctaBar,
            {
              backgroundColor: colors.background,
              borderTopColor: colors.border,
              paddingBottom: Math.max(insets.bottom, 12) + 8,
            },
          ]}
        >
          {}
          <Button
            title={ctaReady ? `Send ${formatNaira(parseFloat(amount))}` : 'Continue'}
            onPress={handleNext}
            size="lg"
          />
        </View>
      )}

      {}
      <Modal
        visible={showBankPicker}
        animationType="slide"
        transparent
        onRequestClose={() => { setShowBankPicker(false); setBankQuery(''); }}
      >
        <View style={styles.modalRoot}>
          {}
          <Pressable
            style={styles.modalScrim}
            onPress={() => { setShowBankPicker(false); setBankQuery(''); }}
            accessibilityRole="button"
            accessibilityLabel="Close bank list"
          />
          <View
            style={[
              styles.modalSheet,
              {
                backgroundColor: colors.background,
                borderColor: colors.border,
                paddingBottom: insets.bottom + 12,
              },
            ]}
          >
            <View style={[styles.modalGrip, { backgroundColor: colors.border }]} />
            <View style={styles.modalHead}>
              <Text style={[styles.modalTitle, { color: colors.foreground }]}>Choose bank</Text>
              <TouchableOpacity
                onPress={() => { setShowBankPicker(false); setBankQuery(''); }}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Close"
              >
                <Feather name="x" size={20} color={colors.mutedForeground} />
              </TouchableOpacity>
            </View>

            {}
            <View style={[styles.bankSearch, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Feather name="search" size={16} color={colors.mutedForeground} />
              <TextInput
                value={bankQuery}
                onChangeText={setBankQuery}
                placeholder="Search bank name"
                placeholderTextColor={colors.mutedForeground}
                autoFocus
                autoCorrect={false}
                style={[styles.bankSearchInput, { color: colors.foreground }]}
                testID="transfer-bank-search"
              />
              {bankQuery ? (
                <TouchableOpacity onPress={() => setBankQuery('')} hitSlop={8}>
                  <Feather name="x-circle" size={16} color={colors.mutedForeground} />
                </TouchableOpacity>
              ) : null}
            </View>

            {banksQ.isLoading ? (
              <View style={styles.bankState}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={[styles.bankStateText, { color: colors.mutedForeground }]}>Loading banks…</Text>
              </View>
            ) : banksQ.isError ? (
              <View style={styles.bankState}>
                <Feather name="wifi-off" size={20} color={colors.mutedForeground} />
                <Text style={[styles.bankStateText, { color: colors.mutedForeground }]}>
                  Couldn't load the bank list.
                </Text>
                <Button title="Retry" variant="outline" size="sm" onPress={() => void banksQ.refetch()} />
              </View>
            ) : filteredBanks.length === 0 ? (
              <View style={styles.bankState}>
                <Text style={[styles.bankStateText, { color: colors.mutedForeground }]}>
                  {bankQuery ? `No bank matches "${bankQuery}".` : 'No banks available.'}
                </Text>
              </View>
            ) : (
              <ScrollView style={styles.bankList} keyboardShouldPersistTaps="handled">
                {popular.length > 0 ? (
                  <View testID="popular-banks">
                    <Text style={[styles.bankSection, { color: colors.mutedForeground }]}>Popular banks</Text>
                    <View style={styles.popularGrid}>
                      {popular.map(({ label, bank: b }) => (
                        <TouchableOpacity
                          key={`popular-${b.code}`}
                          style={styles.popularItem}
                          onPress={() => {
                            setBankCode(b.code);
                            setBankName(b.name);
                            setShowBankPicker(false);
                            setBankQuery('');
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={b.name}
                        >
                          <BankLogo name={b.name} code={b.code} logoUrl={b.logoUrl} size={44} />
                          <Text style={[styles.popularLabel, { color: colors.foreground }]} numberOfLines={1}>
                            {label}
                          </Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                    <Text style={[styles.bankSection, { color: colors.mutedForeground }]}>All banks</Text>
                  </View>
                ) : null}
                {filteredBanks.map((b) => {
                  const chosen = b.code === bankCode;
                  return (
                    <TouchableOpacity
                      key={b.code}
                      style={[styles.bankItem, { borderBottomColor: colors.border }]}
                      onPress={() => {
                        setBankCode(b.code);
                        setBankName(b.name);
                        setShowBankPicker(false);
                        setBankQuery('');
                      }}
                      accessibilityRole="button"
                      accessibilityState={{ selected: chosen }}
                    >
                      {}
                      <BankLogo name={b.name} code={b.code} logoUrl={b.logoUrl} size={36} />
                      <Text style={[styles.bankName, { color: colors.foreground }]} numberOfLines={1}>
                        {b.name}
                      </Text>
                      {chosen ? <Feather name="check" size={18} color={colors.primary} /> : null}
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>

      {}
      <CheckoutSheet
        visible={reviewOpen}
        onClose={() => { setReviewOpen(false); setPinError(''); }}
        onAuthorize={(pin) => void handlePin(pin)}
        biometricScope="transfer"
        onBiometricAuthorized={(nonce) => void handlePin(undefined, nonce)}
        processing={loading}
        error={pinError}
        title="Confirm transfer"
        confirmLabel="Confirm & Send"
        amount={parsedAmount}
        productName={accountName || 'Bank transfer'}
        rows={[
          { label: 'Bank', value: bankName || '—' },
          { label: 'Account', value: accountNumber },
          ...(narration ? [{ label: 'Narration', value: narration }] : []),
        ]}
        utilityFee={feeQuote?.fee}
        feeLabels={{ base: 'Transfer amount', fee: 'PulsePay fee', total: 'Total to be debited' }}
        utilityFeeUnavailable={!feeQuote && !feeQuoteQ.isLoading}
        onRetryUtilityFee={() => void feeQuoteQ.refetch()}
        sourceBalance={availableBalance ?? undefined}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },

  beneHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  beneHeaderAvatar: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
  },
  beneHeaderInitials: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14 },
  beneHeaderName: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  beneHeaderMeta: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5, marginTop: 1 },
  beneHeaderBank: {
    paddingHorizontal: 8,
    height: 22,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  beneHeaderBankText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10, letterSpacing: 0.2 },
  content: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 16, gap: 10, flexGrow: 1 },
  section: { gap: 12 },
  ctaBar: {
    paddingHorizontal: 20,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  inputLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },

  stripBlock: { gap: 10 },
  stripLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, letterSpacing: 0.3, textTransform: 'uppercase' },
  strip: { gap: 14, paddingRight: 4, paddingBottom: 2, flexDirection: 'row' },
  stripNamePlaceholder: { height: 11.5, width: 44, borderRadius: 4, marginTop: 2 },
  stripTagPlaceholder: { height: 9.5, width: 34, borderRadius: 4 },
  stripItem: { width: 62, alignItems: 'center', gap: 6 },
  stripAvatarWrap: { width: 52, height: 52 },
  stripAvatar: { width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center', borderWidth: 2 },
  stripInitials: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17 },
  stripBadge: {
    position: 'absolute',
    bottom: -4,
    left: -3,
    right: -3,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 3,
    paddingVertical: 1.5,
    alignItems: 'center',
  },
  stripBadgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 8, letterSpacing: 0.2 },
  stripName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5, marginTop: 2 },
  stripTag: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 9.5 },

  smartBar: { borderWidth: 1.5, padding: 14, gap: 12 },
  /*
   * The clipboard offer, inside the account card and below the input.
   *
   * A hairline above it rather than a filled panel: this is a shortcut, not a result, and it must not
   * compete with the resolved recipient name — which is the one thing on this screen the customer
   * genuinely has to read before sending.
   */
  pasteRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 12,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  pasteTap: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 32 },
  pasteText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },

  smartRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  smartInput: {
    flex: 1,
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 22,
    letterSpacing: 2,
    padding: 0,
    fontVariant: ['tabular-nums'],
  },
  bankChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    alignSelf: 'flex-start',
    maxWidth: '100%',
    paddingHorizontal: 12,
    height: 38,
    borderRadius: 19,
    borderWidth: StyleSheet.hairlineWidth,
  },
  bankChipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, flexShrink: 1 },
  skeletonCard: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 14, padding: 12, minHeight: 58 },
  skeletonDot: { width: 30, height: 30, borderRadius: 15 },
  skeletonLine: { height: 10, borderRadius: 5 },
  resolvedCard: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 14, padding: 12, minHeight: 58 },
  resolvedName: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15.5 },
  resolvedBank: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5, marginTop: 1, opacity: 0.85 },

  amountSection: { gap: 12 },
  amountLabelRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 8,
  },
  amountAvailable: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12.5,
    flexShrink: 1,
  },
  amountRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  amountPrefix: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 32 },
  amountInput:{ flex: 1, fontFamily: 'PlusJakartaSans_700Bold', fontSize: 32, letterSpacing: 0, padding: 0 },
  amountRule: { height: StyleSheet.hairlineWidth, marginTop: -2 },
  amountWords: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12.5,
    lineHeight: 17,
    marginTop: -4,
  },
  pillRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 8,
    rowGap: 10,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 13,
    height: 36,
    borderRadius: 18,
    borderWidth: 1.5,
  },
  pillBalance: {},
  pillText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },

  modalRoot: { flex: 1, justifyContent: 'flex-end' },
  modalScrim: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.5)' },
  modalSheet: {
    maxHeight: '85%',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingTop: 10,
    gap: 12,
  },
  modalGrip: { width: 40, height: 4, borderRadius: 2, alignSelf: 'center' },
  modalHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  modalTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 19 },
  bankSearch: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    height: 48,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  bankSearchInput: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, paddingVertical: 0 },
  bankState: { alignItems: 'center', justifyContent: 'center', gap: 10, paddingVertical: 32, paddingHorizontal: 16 },
  bankStateText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, textAlign: 'center' },
  bankList: { flexGrow: 0 },
  bankSection: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, marginTop: 6, marginBottom: 10 },
  popularGrid: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 14, marginBottom: 14 },
  popularItem: { width: '33.33%', alignItems: 'center', gap: 6 },
  popularLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12, textAlign: 'center' },
  bankItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  bankMark: { width: 38, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 2 },
  bankMarkText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 9.5 },
  bankName: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14.5, flex: 1 },
  beneList: { borderWidth: 1, overflow: 'hidden' },
  beneItem: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  beneAvatar: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  beneName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  beneMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 1 },
  hintText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  successContainer: { alignItems: 'center', gap: 12, paddingTop: 40, paddingHorizontal: 24 },
});

export default function SendExternalScreenRoute() {
  return <SendExternalScreen key={useScreenInstance('/send-external')} />;
}
