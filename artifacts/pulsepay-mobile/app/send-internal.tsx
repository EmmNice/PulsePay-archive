import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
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
import { checkAffordability } from '@workspace/money-rules';
import { CurrencyInput } from '@/components/CurrencyInput';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';

import { Banner } from '@/components/StateViews';
import { ReducedLimitBanner } from '@/components/ReducedLimitBanner';
import { Avatar } from '@/components/Avatar';
import { p2pQuotePath, readP2PQuote, type P2PQuoteResponse } from '@/lib/p2pFee';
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
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { useClipboardAccountSuggestion } from '@/hooks/useClipboardAccountSuggestion';
import { formatAccountForDisplay } from '@/lib/clipboardAccount';

// No 'pin' step: the PIN is collected inside CheckoutSheet, as in the bank transfer and bill flows.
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

  /**
   * Available balance, so an unaffordable amount is caught before the PIN.
   * `/api/wallet` returns `balance` as a numeric string ("19000.00"), so use `parseAmount`, not a typeof check.
   */
  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<{ balance?: string | number | null }>('/api/wallet'),
    staleTime: 30 * 1000,
  });
  const availableBalance = parseAmount(walletQ.data?.balance);

  /*
   * Recent PulsePay recipients, using the same endpoint and helper as the Send-money hub.
   * Filter to internal rows before `recentBeneficiaries`, because it caps its output and
   * external rows would otherwise fill the cap.
   */
  const beneficiariesQ = useQuery({
    queryKey: ['beneficiaries'],
    queryFn: () => api.get<Beneficiary[]>('/api/transfers/beneficiaries'),
    staleTime: 5 * 60 * 1000,
  });
  const recentInternal = useMemo(
    () => recentBeneficiaries((beneficiariesQ.data ?? []).filter(isInternalBeneficiary), 8),
    [beneficiariesQ.data],
  );

  /*
   * Photos for saved PulsePay recipients only (api-server transfers/recipientPhotos.ts).
   * No photo or a failed load falls back to initials.
   */
  const photosQ = useQuery({
    queryKey: ['beneficiary-photos'],
    queryFn: () => api.get<{ photos: Record<string, string> }>('/api/transfers/beneficiaries/photos'),
    enabled: recentInternal.length > 0,
    staleTime: 10 * 60 * 1000,
    retry: false,
  });
  const photoFor = (accountNumber: string | null | undefined): string | null =>
    (accountNumber && photosQ.data?.photos?.[accountNumber]) || null;

  /** Account number passed from the bank-transfer screen when it resolves to a PulsePay account. */
  const { account } = useLocalSearchParams<{ account?: string }>();

  const [step, setStep] = useState<Step>('recipient');
  // Receipt for the transfer just made, from the route's receipt block.
  const [transferReceipt, setTransferReceipt] = useState<ReceiptData | null>(null);
  /** The view the image receipt is captured from. */
  const receiptRef = useRef<View>(null);
  const receiptOwner = useReceiptOwner();
  const [identifier, setIdentifier] = useState(account ?? '');

  // Clipboard suggestion only on the recipient step.
  const ownAccount = useAccountNumber();
  const clipboardAccount = useClipboardAccountSuggestion({
    current: identifier,
    ownAccountNumber: ownAccount.accountNumber,
    enabled: step === 'recipient',
  });
  const [recipient, setRecipient] = useState<RecipientInfo | null>(null);
  /** Whether the review-and-authorise sheet is up. Mirrors send-external. */
  const [reviewOpen, setReviewOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [narration, setNarration] = useState('');
  const [loading, setLoading] = useState(false);
  const [lookupLoading, setLookupLoading] = useState(false);

  /*
   * Account number the in-flight lookup is for. The debounce cannot cancel a request already
   * sent, and a stale reply would set `recipient`, which is where the money goes. Checked
   * when the result is applied. Same guard as web Transfer and send-external.
   */
  const resolveRequestToken = useRef<string>('');
  const [error, setError] = useState('');
  /** Why the automatic account lookup failed, shown with a retry. */
  const [resolveError, setResolveError] = useState('');
  /** The institution the resolver named, shown beside the account holder. */
  const [bankLabel, setBankLabel] = useState('');
  const [pinError, setPinError] = useState('');
  const [txRef, setTxRef] = useState('');
  const [outcome, setOutcome] = useState<MoneyErrorView | null>(null);
  const describeError = useMoneyError('transfer');

  // One key per transfer intent, so a retry cannot become a second transfer. See send-external.tsx.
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

  /**
   * Resolve a 10-digit account number to a name automatically.
   * The endpoint checks our own accounts before a provider name enquiry. A @tag or email
   * still needs the manual "Look up" button, which uses user search.
   */
  const resolveAccountNumber = async (acct: string) => {
    // Claim the lookup, so a slower earlier reply cannot set the recipient.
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

      // The number on screen has changed since this request, so drop the reply.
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
      // A real account at another bank: it needs the bank-transfer flow, where the bank is chosen.
      setResolveError('Not a PulsePay account. Send it as a bank transfer instead.');
    } catch (err: unknown) {
      // A stale request's failure is not this request's failure.
      if (resolveRequestToken.current !== token) return;
      setResolveError(toUserMessage(err, 'transfer'));
    } finally {
      // Only the newest lookup clears the spinner.
      if (resolveRequestToken.current === token) setLookupLoading(false);
    }
  };

  /** Debounced at 500ms and only for 10 digits, because the endpoint is rate-limited. */
  useEffect(() => {
    const acct = identifier.trim();
    if (!/^\d{10}$/.test(acct)) {
      // Abandon any in-flight lookup so its answer cannot set the recipient.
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

  /*
   * Server-quoted fee under the admin-configured rule (free, or N free a day then a fee).
   * Display only; the server charges what it decides.
   */
  const quotedAmount = parseAmount(amount) ?? 0;
  const feeQuoteQ = useQuery({
    queryKey: ['p2p-fee-preview', quotedAmount],
    queryFn: () => api.get<P2PQuoteResponse>(p2pQuotePath(quotedAmount)),
    enabled: step === 'amount' && quotedAmount > 0,
    staleTime: 0,
    retry: 1,
  });
  const p2pQuote = feeQuoteQ.data ? readP2PQuote(feeQuoteQ.data, quotedAmount) : null;

  const handleAmountNext = () => {
    const num = parseFloat(amount.replace(/,/g, ''));
    if (!num || num <= 0) { setError('Enter a valid amount'); return; }

    /*
     * Check affordability before the PIN, so a failed attempt does not count towards lockout.
     * Checked against amount plus the quoted fee. An unknown balance does not block
     * (lib/affordability.ts); the server is the real gate.
     */
    if (feeQuoteQ.isError) {
      setError('We could not confirm the transfer fee just now. Check your connection and try again.');
      return;
    }
    if (!p2pQuote) {
      setError('Confirming the fee — one moment.');
      return;
    }
    const affordability = checkAffordability(p2pQuote.total, availableBalance);
    if (!affordability.affordable) {
      setError(
        `Insufficient wallet balance. You need ${formatNaira(affordability.shortfall)} more to send this.`,
      );
      return;
    }

    setError('');
    setIdempotencyKey(newIdempotencyKey());
    // Open the review-and-authorise sheet, which also collects the PIN.
    setReviewOpen(true);
  };

  /**
   * Authorise with a typed PIN or a single-use biometric grant nonce.
   * Only a typed PIN is pre-checked with `verifyPin`, so wrong-PIN copy shows here;
   * `/api/pin/verify` does not understand biometric grants, so those go straight to the transfer.
   */
  const handlePin = async (pin?: string, biometricAuthorization?: string) => {
    setPinError('');
    setLoading(true);
    try {
      if (pin) {
        const pinCheck = await verifyPin(pin);
        if (!pinCheck.valid) {
          // The backend message carries remaining attempts and the 24-hour money-out restriction.
          setPinError(pinCheck.message ?? 'Incorrect PIN');
          setLoading(false);
          return;
        }
      }
      const num = parseFloat(amount.replace(/,/g, ''));
      // Backend takes toUserId, amount, optional note, and pin or biometricAuthorization.
      const sent = await api.post<{ receipt?: TransferReceiptPayload }>(
        '/api/transfers/internal',
        {
          toUserId: recipient?.id,
          amount: num,
          /*
         * The customer's narration only, with no generated fallback; the server resolves the
         * counterparty name for display. Undefined when empty, so the column stays NULL.
         */
        note: narration.trim() || undefined,
          ...(pin ? { pin } : {}),
          ...(biometricAuthorization ? { biometricAuthorization } : {}),
        },
        { idempotencyKey: idempotencyKey ?? newIdempotencyKey() },
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      // Close the sheet: CheckoutSheet is a full-screen Modal and would hide the success screen.
      setReviewOpen(false);
      if (sent?.receipt) {
        setTransferReceipt(buildTransferReceipt(sent.receipt, receiptOwner, narration, { kind: 'pulsepay' }));
      }
      setStep('success');
    } catch (err: unknown) {
      const view = describeError(err);
      // A wrong PIN stays on the pad; anything else gets the outcome screen.
      if (view.action === 'retry' || view.action === 'step-up') {
        setPinError(view.message);
      } else {
        /*
         * Close the sheet so the outcome is visible. It may say the transfer could not be
         * confirmed, and money may already have moved.
         */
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

      {/*
        Explicit flex plus a bottom inset (see lib/__tests__/transferLayout.test.ts). The CTAs are
        inside the scroll view, so without the padding they sit under the Android navigation bar.
        `Math.max(…, 12)` covers devices reporting a zero inset.
      */}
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
            <ReducedLimitBanner />
            {/*
              Tapping a recent only sets `identifier`; the debounced lookup resolves the name, so the
              saved name is never trusted (accounts can be closed or reassigned).
            */}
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
                          {photoFor(b.recipientAccountNumber) ? (
                            <Avatar
                              url={photoFor(b.recipientAccountNumber)}
                              size={46}
                              radius={23}
                              fallback={recipientInitials(b.recipientAccountName)}
                            />
                          ) : (
                            <Text
                              style={[
                                styles.stripInitials,
                                { color: active ? colors.primaryForeground : colors.primary },
                              ]}
                            >
                              {recipientInitials(b.recipientAccountName)}
                            </Text>
                          )}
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

            {/*
              Offer a ten-digit account number from the clipboard (lib/clipboardAccount.ts). Tapping
              sets `identifier` and the debounced lookup confirms the name.
            */}
            {clipboardAccount.suggestion ? (
              <View style={styles.pasteRow}>
                <Pressable
                  onPress={() => {
                    setIdentifier(clipboardAccount.suggestion!);
                    setError('');
                    setRecipient(null);
                    clipboardAccount.accept();
                  }}
                  style={styles.pasteTap}
                  accessibilityRole="button"
                  accessibilityLabel={`Use copied account number ${formatAccountForDisplay(clipboardAccount.suggestion)}`}
                  testID="internal-clipboard-suggestion"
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
                  testID="internal-clipboard-dismiss"
                >
                  <Feather name="x" size={16} color={colors.mutedForeground} />
                </Pressable>
              </View>
            ) : null}

            {/*
              Lookup status: working, found, or failed and why. The holder's name is confirmed
              before the amount step, the last chance to catch a mistyped digit.
            */}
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
                  <RecipientFace
                    photo={photoFor(recipient.accountNumber)}
                    name={recipient.name}
                    tint={colors.primary}
                  />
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

            {/* Only a @tag or email needs this; an account number resolves automatically. */}
            {!recipient && !lookupLoading && !/^\d{10}$/.test(identifier.trim()) ? (
              <Button title="Look up" onPress={handleLookup} loading={lookupLoading} />
            ) : null}
          </View>
        )}

        {step === 'amount' && recipient && (
          <View style={styles.section}>
            <View style={[styles.recipientCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              <RecipientFace
                photo={photoFor(recipient.accountNumber)}
                name={recipient.name}
                tint={colors.primary}
              />
              <View>
                <Text style={[styles.recipientName, { color: colors.foreground }]}>{recipient.name}</Text>
                <Text style={[styles.recipientId, { color: colors.mutedForeground }]}>{recipient.accountNumber}</Text>
              </View>
            </View>
            {/* Shared amount field with live grouping and the amount in words (components/CurrencyInput.tsx). */}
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
            {/* Show the receipt; without a receipt block, fall back to the amount-and-name subtitle. */}
            {/* The success header shows on both paths. */}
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
                {/* Full printable receipt, as in PurchaseResult. */}
                <ViewFullReceipt receipt={transferReceipt} />
                <ShareReceipt receipt={transferReceipt} variant="link" />
              </>
            ) : null}
            <Button title="Done" onPress={() => router.replace('/(tabs)')} style={{ marginTop: 16 }} />
          </View>
        )}
      </ScrollView>

      {/*
        The same CheckoutSheet as other money-out flows. No bank row on an internal transfer;
        the fee row shows "Free" rather than being omitted.
      */}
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
          ...(p2pQuote && p2pQuote.fee > 0 ? [] : [{ label: 'Fee', value: 'Free', muted: true }]),
          ...(p2pQuote?.summary ? [{ label: 'PulsePay transfers', value: p2pQuote.summary, muted: true }] : []),
        ]}
        utilityFee={p2pQuote && p2pQuote.fee > 0 ? p2pQuote.fee : undefined}
        feeLabels={{ base: 'Transfer amount', fee: 'PulsePay fee', total: 'Total to be debited' }}
        sourceBalance={availableBalance ?? undefined}
      />
    </KeyboardAvoidingView>
  );
}

/** A saved recipient's photo, or their initial. */
function RecipientFace({ photo, name, tint }: { photo: string | null; name?: string; tint: string }) {
  if (photo) return <Avatar url={photo} size={44} radius={22} fallback={name?.[0] ?? '?'} />;
  return (
    <View style={[styles.recipientAvatar, { backgroundColor: `${tint}18` }]}>
      <Text style={[styles.recipientInitial, { color: tint }]}>{name?.[0] ?? '?'}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  // `paddingBottom` comes from the safe-area inset at the call site, since it depends on the device.
  content: { paddingHorizontal: 20, paddingTop: 20, gap: 16, flexGrow: 1 },
  section: { gap: 14 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 18 },

  /*
   * Recents strip: same measurements as the bank-transfer strip. Shows the masked account
   * number instead of a bank badge, since every recipient here is a PulsePay wallet.
   */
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
  // Plus Jakarta Sans, not Outfit: Outfit has no U+20A6 naira sign (see moneyGlyphs.test.ts).
  stripInitials: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17 },
  stripName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5 },
  stripAccount: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 9.5 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  // Clipboard offer is a plain row so it cannot be mistaken for the confirmed recipient name.
  pasteRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 2 },
  pasteTap: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 32 },
  pasteText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },

  resolvingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 2 },
  hintText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  recipientCard: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderWidth: StyleSheet.hairlineWidth },
  recipientAvatar: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  recipientInitial: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  recipientName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  recipientId: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  // Centred; `flexGrow: 1` on `content` lets this take the full height.
  successContainer: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, paddingHorizontal: 24 },
});

/*
 * Keyed on `useScreenInstance`, so leaving the route and returning mounts a fresh screen with
 * no leftover state. A remount avoids maintaining a list of fields to reset.
 */
export default function SendInternalScreenRoute() {
  return <SendInternalScreen key={useScreenInstance('/send-internal')} />;
}
