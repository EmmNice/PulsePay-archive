import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { api, formatNaira, newIdempotencyKey, parseAmount } from '@/lib/api';
import { checkAffordability } from '@/lib/affordability';
import { CurrencyInput } from '@/components/CurrencyInput';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';

import { Banner } from '@/components/StateViews';
import { useMoneyError, type MoneyErrorView } from '@/hooks/useMoneyError';
import { toUserMessage } from '@/lib/errors';
import { ReceiptCard } from '@/components/ReceiptCard';
import { SuccessHeader } from '@/components/SuccessHeader';
import { ViewFullReceipt } from '@/components/FullReceipt';
import { ShareReceipt } from '@/components/ShareReceipt';
import { useReceiptOwner } from '@/hooks/useReceiptOwner';
import { buildTransferReceipt, type TransferReceiptPayload } from '@/lib/receiptFromTransaction';
import {
  isInternalBeneficiary,
  maskAccountForDisplay,
  recentBeneficiaries,
  recipientInitials,
  recipientShortName,
  type Beneficiary,
} from '@/lib/transferLogic';
import type { ReceiptData } from '@/lib/receipt';
import { useScreenInstance } from '@/hooks/useScreenInstance';

type Step = 'recipient' | 'amount' | 'success' | 'outcome';

interface RecipientInfo {
  id: string;
  accountNumber: string;
  name: string;
  firstName?: string;
  lastName?: string;
  tag?: string;
  email?: string;
}

function SendInternalScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyPin } = useAuth();

  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<{ balance?: string | number | null }>('/api/wallet'),
    staleTime: 30 * 1000,
  });
  const availableBalance = parseAmount(walletQ.data?.balance);

  const beneficiariesQ = useQuery({
    queryKey: ['beneficiaries'],
    queryFn: () => api.get<Beneficiary[]>('/api/transfers/beneficiaries'),
    staleTime: 5 * 60 * 1000,
  });
  const recentInternal = useMemo(
    () => recentBeneficiaries((beneficiariesQ.data ?? []).filter(isInternalBeneficiary), 8),
    [beneficiariesQ.data],
  );

  const { account } = useLocalSearchParams<{ account?: string }>();

  const [step, setStep] = useState<Step>('recipient');
  const [transferReceipt, setTransferReceipt] = useState<ReceiptData | null>(null);
  const receiptRef = useRef<View>(null);
  const receiptOwner = useReceiptOwner();
  const [identifier, setIdentifier] = useState(account ?? '');
  const [recipient, setRecipient] = useState<RecipientInfo | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [narration, setNarration] = useState('');
  const [loading, setLoading] = useState(false);
  const [lookupLoading, setLookupLoading] = useState(false);

  const resolveRequestToken = useRef<string>('');
  const [error, setError] = useState('');
  const [resolveError, setResolveError] = useState('');
  const [bankLabel, setBankLabel] = useState('');
  const [pinError, setPinError] = useState('');
  const [txRef, setTxRef] = useState('');
  const [outcome, setOutcome] = useState<MoneyErrorView | null>(null);
  const describeError = useMoneyError('transfer');

  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);

  const handleLookup = async () => {
    if (!identifier.trim()) { setError('Enter account number, tag, or email'); return; }
    setLookupLoading(true);
    setError('');
    try {
      const results = await api.get<RecipientInfo[]>(
        `/api/users/search?q=${encodeURIComponent(identifier.trim())}`
      );
      const found = Array.isArray(results) ? results[0] : results;
      if (!found) { setError('User not found'); return; }
      setRecipient(found);
      setStep('amount');
    } catch (err: any) {
      setError(err?.message || 'User not found');
    } finally {
      setLookupLoading(false);
    }
  };

  const resolveAccountNumber = async (acct: string) => {
    const token = acct;
    resolveRequestToken.current = token;
    setLookupLoading(true);
    setError('');
    setResolveError('');
    try {
      const res = await api.post<{
        resolved?: boolean;
        isInternal?: boolean;
        isSelf?: boolean;
        userId?: string;
        accountNumber?: string;
        accountName?: string;
        bankName?: string | null;
      }>('/api/transfers/resolve-account', { accountNumber: acct });

      if (resolveRequestToken.current !== token) return;

      if (res.resolved && res.isInternal && res.userId) {
        if (res.isSelf) {
          setError('That is your own account. Enter someone else\'s account number.');
          return;
        }
        setRecipient({
          id: res.userId,
          accountNumber: res.accountNumber ?? acct,
          name: res.accountName ?? 'PulsePay user',
        });
        setBankLabel(res.bankName || 'PulsePay');
        return;
      }
      setResolveError('Not a PulsePay account. Send it as a bank transfer instead.');
    } catch (err: unknown) {
      if (resolveRequestToken.current !== token) return;
      setResolveError(toUserMessage(err, 'transfer'));
    } finally {
      if (resolveRequestToken.current === token) setLookupLoading(false);
    }
  };

  useEffect(() => {
    const acct = identifier.trim();
    if (!/^\d{10}$/.test(acct)) {
      resolveRequestToken.current = '';
      setResolveError('');
      setBankLabel('');
      return;
    }
    const timer = setTimeout(() => {
      void resolveAccountNumber(acct);
    }, 500);
    return () => clearTimeout(timer);
  }, [identifier]);

  const handleAmountNext = () => {
    const num = parseFloat(amount.replace(/,/g, ''));
    if (!num || num <= 0) { setError('Enter a valid amount'); return; }

    const affordability = checkAffordability(num, availableBalance);
    if (!affordability.affordable) {
      setError(
        `Insufficient wallet balance. You need ${formatNaira(affordability.shortfall)} more to send this.`,
      );
      return;
    }

    setError('');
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
      const num = parseFloat(amount.replace(/,/g, ''));
      const sent = await api.post<{ receipt?: TransferReceiptPayload }>(
        '/api/transfers/internal',
        {
          toUserId: recipient?.id,
          amount: num,
        note: narration.trim() || undefined,
          ...(pin ? { pin } : {}),
          ...(biometricAuthorization ? { biometricAuthorization } : {}),
        },
        { idempotencyKey: idempotencyKey ?? newIdempotencyKey() },
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setReviewOpen(false);
      if (sent?.receipt) {
        setTransferReceipt(buildTransferReceipt(sent.receipt, receiptOwner, narration));
      }
      setStep('success');
    } catch (err: unknown) {
      const view = describeError(err);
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
        <TouchableOpacity onPress={() => (step === 'recipient' ? router.back() : setStep(step === 'amount' ? 'recipient' : 'recipient'))} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Send to PulsePay</Text>
        <View style={{ width: 32 }} />
      </View>

      {}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, 12) + 16 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        {step === 'recipient' && (
          <View style={styles.section}>
            {}
            {recentInternal.length > 0 ? (
              <View style={styles.stripBlock}>
                <Text style={[styles.stripLabel, { color: colors.mutedForeground }]}>Recent</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={styles.strip}
                >
                  {recentInternal.map((b) => {
                    const active = identifier.replace(/\D/g, '') === b.recipientAccountNumber;
                    return (
                      <TouchableOpacity
                        key={b.recipientAccountNumber}
                        style={styles.stripItem}
                        onPress={() => {
                          setError('');
                          setResolveError('');
                          setRecipient(null);
                          setIdentifier(b.recipientAccountNumber);
                        }}
                        activeOpacity={0.75}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        accessibilityLabel={`${b.recipientAccountName}, PulsePay`}
                        testID={`internal-recent-${b.recipientAccountNumber}`}
                      >
                        <View
                          style={[
                            styles.stripAvatar,
                            {
                              backgroundColor: active ? colors.primary : `${colors.primary}1F`,
                              borderColor: active ? colors.primary : 'transparent',
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.stripInitials,
                              { color: active ? colors.primaryForeground : colors.primary },
                            ]}
                          >
                            {recipientInitials(b.recipientAccountName)}
                          </Text>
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
                        <Text
                          style={[styles.stripAccount, { color: colors.mutedForeground }]}
                          numberOfLines={1}
                        >
                          {maskAccountForDisplay(b.recipientAccountNumber)}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>
              </View>
            ) : null}

            <Text style={[styles.label, { color: colors.foreground }]}>Who are you sending to?</Text>
            <FormInput
              placeholder="Account number, @tag, or email"
              value={identifier}
              onChangeText={(t) => { setIdentifier(t); setError(''); setRecipient(null); }}
              autoFocus
              autoCapitalize="none"
              leftIcon={<Feather name="search" size={16} color={colors.mutedForeground} />}
            />

            {}
            {lookupLoading ? (
              <View style={styles.resolvingRow}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={[styles.hintText, { color: colors.mutedForeground }]}>
                  Checking account name…
                </Text>
              </View>
            ) : resolveError ? (
              <View style={{ gap: 8 }}>
                <Banner tone="warning" message={resolveError} />
                <Button
                  title="Try again"
                  variant="outline"
                  onPress={() => void resolveAccountNumber(identifier.trim())}
                />
                <Button
                  title="Send as a bank transfer"
                  variant="ghost"
                  onPress={() => router.replace('/send-external')}
                />
              </View>
            ) : recipient ? (
              <View style={{ gap: 12 }}>
                <View style={[styles.recipientCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
                  <View style={[styles.recipientAvatar, { backgroundColor: `${colors.primary}18` }]}>
                    <Text style={[styles.recipientInitial, { color: colors.primary }]}>
                      {recipient.name?.[0] ?? '?'}
                    </Text>
                  </View>
                  <View>
                    <Text style={[styles.recipientName, { color: colors.foreground }]}>{recipient.name}</Text>
                    <Text style={[styles.recipientId, { color: colors.mutedForeground }]}>
                      {recipient.accountNumber}
                      {bankLabel ? ` · ${bankLabel}` : ''}
                    </Text>
                  </View>
                </View>
                <Button title="Continue" onPress={() => { setError(''); setStep('amount'); }} />
              </View>
            ) : null}

            {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}

            {}
            {!recipient && !lookupLoading && !/^\d{10}$/.test(identifier.trim()) ? (
              <Button title="Look up" onPress={handleLookup} loading={lookupLoading} />
            ) : null}
          </View>
        )}

        {step === 'amount' && recipient && (
          <View style={styles.section}>
            <View style={[styles.recipientCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              <View style={[styles.recipientAvatar, { backgroundColor: `${colors.primary}18` }]}>
                <Text style={[styles.recipientInitial, { color: colors.primary }]}>
                  {recipient.name?.[0] ?? '?'}
                </Text>
              </View>
              <View>
                <Text style={[styles.recipientName, { color: colors.foreground }]}>{recipient.name}</Text>
                <Text style={[styles.recipientId, { color: colors.mutedForeground }]}>{recipient.accountNumber}</Text>
              </View>
            </View>
            {}
            <Text style={[styles.label, { color: colors.foreground, fontSize: 13 }]}>Amount</Text>
            <CurrencyInput
              size="hero"
              value={amount}
              onChangeValue={(v) => { setAmount(v); setError(''); }}
              testID="send-internal-amount"
            />
            <FormInput
              label="Narration (optional)"
              placeholder="What's this for?"
              value={narration}
              onChangeText={setNarration}
              leftIcon={<Feather name="message-square" size={16} color={colors.mutedForeground} />}
            />
            {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
            <Button title={`Send ${amount ? formatNaira(parseFloat(amount)) : ''}`} onPress={handleAmountNext} />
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
                  setStep('amount');
                }}
              />
            )}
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
                  : `${formatNaira(parseFloat(amount))} sent to ${recipient?.name}`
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
        amount={parseFloat(amount.replace(/,/g, '')) || 0}
        productName={recipient?.name || 'PulsePay transfer'}
        rows={[
          { label: 'To', value: recipient?.name ?? '—' },
          ...(recipient?.accountNumber
            ? [{ label: 'Account', value: recipient.accountNumber }]
            : []),
          ...(recipient?.tag ? [{ label: 'PulsePay tag', value: `@${recipient.tag}` }] : []),
          ...(narration.trim() ? [{ label: 'Note', value: narration.trim() }] : []),
          { label: 'Fee', value: 'Free', muted: true },
        ]}
        sourceBalance={availableBalance ?? undefined}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { paddingHorizontal: 20, paddingTop: 20, gap: 16, flexGrow: 1 },
  section: { gap: 14 },
  label: { fontFamily: 'Outfit_600SemiBold', fontSize: 18 },

  stripBlock: { gap: 10 },
  stripLabel: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 12.5,
    letterSpacing: 0.3,
    textTransform: 'uppercase',
  },
  strip: { gap: 14, paddingRight: 4, paddingBottom: 2, flexDirection: 'row' },
  stripItem: { width: 62, alignItems: 'center', gap: 4 },
  stripAvatar: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
  },
  stripInitials: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17 },
  stripName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5 },
  stripAccount: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 9.5 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  resolvingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 2 },
  hintText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  recipientCard: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderWidth: StyleSheet.hairlineWidth },
  recipientAvatar: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  recipientInitial: { fontFamily: 'Outfit_700Bold', fontSize: 18 },
  recipientName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  recipientId: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  successContainer: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, paddingHorizontal: 24 },
});

export default function SendInternalScreenRoute() {
  return <SendInternalScreen key={useScreenInstance('/send-internal')} />;
}
