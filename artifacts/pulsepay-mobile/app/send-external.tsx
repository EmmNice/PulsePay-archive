import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { api, formatNaira, newIdempotencyKey, parseAmount } from '@/lib/api';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { PinStepUp } from '@/components/PinStepUp';
import { Banner } from '@/components/StateViews';
import { useMoneyError, type MoneyErrorView } from '@/hooks/useMoneyError';
import { toUserMessage } from '@/lib/errors';
import {
  filterBanks,
  matchBeneficiaries,
  maskAccountForDisplay,
  validateTransferAmount,
  type Beneficiary,
} from '@/lib/transferLogic';
import type { Bank, Wallet } from '@/lib/types';

type Step = 'form' | 'pin' | 'success' | 'outcome';

export default function SendExternalScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyPin } = useAuth();

  const [step, setStep] = useState<Step>('form');
  const [bankCode, setBankCode] = useState('');
  const [bankName, setBankName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [accountName, setAccountName] = useState('');
  const [amount, setAmount] = useState('');
  const [narration, setNarration] = useState('');
  const [verifyLoading, setVerifyLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [pinError, setPinError] = useState('');
  const [showBankPicker, setShowBankPicker] = useState(false);
  const [outcome, setOutcome] = useState<MoneyErrorView | null>(null);
  const [verifyFailed, setVerifyFailed] = useState(false);
  /** Why the last name lookup could not complete — shown inline, with a retry. */
  const [resolveError, setResolveError] = useState('');
  /** Set when the number turns out to be a PulsePay account: an offer, not an error. */
  const [internalOffer, setInternalOffer] = useState<string | null>(null);
  /*
   * The server looked, found no PulsePay account, and cannot go further without
   * knowing which bank to ask. Distinct from `verifyFailed`: nothing failed, the
   * customer simply has one field left to fill. Tracked as state rather than
   * inferred from `!bankCode` so the hint only appears once the lookup has
   * actually come back and said so.
   */
  const [needsBank, setNeedsBank] = useState(false);
  const describeError = useMoneyError('transfer');

  /*
   * Which (number, bank) pair the in-flight lookup belongs to.
   *
   * The debounce stops most overlap but not all of it: type ten digits, let the
   * request leave, then pick a bank, and the first response is still travelling
   * when the second one starts. Nothing orders them, so a late reply for the
   * bankless enquiry can land after the bank-specific one and overwrite a correct
   * name with a stale one. Showing the wrong account holder is the single thing
   * this lookup exists to prevent, so every result is checked against this ref
   * before it is applied — the same guard web uses (`resolveRequestToken`).
   */
  const resolveRequestToken = useRef<string>('');

  /*
   * One key per transfer intent, generated when the customer commits at the PIN
   * step and held until the transfer resolves or they change the details.
   *
   * This is what makes a retry safe. Without it the backend falls back to
   * fingerprinting the request, which cannot distinguish a genuine second ₦5,000
   * transfer to the same person from a retry of the first one — so it must guess,
   * and either guess loses somebody money.
   */
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);

  const banksQ = useQuery({
    queryKey: ['banks'],
    queryFn: () => api.get<Bank[]>('/api/transfers/banks'),
    staleTime: 60 * 60 * 1000,
    // The provider list is a transient dependency — a 502/503 from 9PSB or a blip on
    // the customer's connection should not permanently strand the transfer form, so
    // retry a couple of times before surfacing the error+retry UI below.
    retry: 2,
  });

  const banks = banksQ.data ?? [];
  /** Free-text filter for the bank picker — the list is hundreds of institutions long. */
  const [bankQuery, setBankQuery] = useState('');
  const filteredBanks = filterBanks(banks, bankQuery);

  /*
   * Prior recipients, so a customer paying someone again does not retype ten digits
   * or hunt for the bank. `/api/transfers/beneficiaries` returns them most-recent
   * first; `matchBeneficiaries` prefix-matches what has been typed so far.
   */
  const beneficiariesQ = useQuery({
    queryKey: ['beneficiaries'],
    queryFn: () => api.get<Beneficiary[]>('/api/transfers/beneficiaries'),
    staleTime: 5 * 60 * 1000,
  });
  // Suggestions are for the "pick a prior recipient" path: shown only while no bank is
  // chosen and no name confirmed. Once either is true the customer is in the manual
  // flow and the live lookup owns the name.
  const beneficiaryMatches =
    accountName || internalOffer || bankCode ? [] : matchBeneficiaries(beneficiariesQ.data ?? [], accountNumber);

  /*
   * Available balance, read once, to catch "more than you have" on the form rather
   * than after the customer has authorised with their PIN. The server remains the
   * real gate; this is only faster feedback.
   */
  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<Wallet>('/api/wallet'),
    staleTime: 30 * 1000,
  });
  /*
   * Coerced, not type-checked.
   *
   * `/api/wallet` serialises `balance` from a Postgres `numeric`, which arrives as a
   * STRING ("19000.00") even though the type once claimed `number`. A `typeof === 'number'`
   * test therefore fell through to `null` every single time — silently disabling both the
   * "Balance: …" hint below and the client-side "more than you have" check in `handleNext`,
   * so the customer only learned they were short after entering their PIN. Parse and check
   * finiteness instead, so a malformed value still yields `null` rather than `NaN`
   * (which would compare false against everything and quietly pass the check again).
   */
  const availableBalance = parseAmount(walletQ.data?.balance);

  /** Fill everything from a saved beneficiary in one tap. */
  const pickBeneficiary = (b: Beneficiary) => {
    setAccountNumber(b.recipientAccountNumber);
    setBankCode(b.recipientBankCode);
    setBankName(b.recipientBankName);
    // Show the known name immediately; the effect below still re-confirms it against
    // the provider, so a renamed or closed account is caught rather than trusted.
    setAccountName(b.recipientAccountName);
    setShowBankPicker(false);
    setBankQuery('');
  };

  /**
   * Resolve the account name from the number and the bank.
   *
   * Goes through `/api/transfers/resolve-account` rather than
   * `/verify-account`, because that endpoint checks PulsePay's own accounts
   * before spending a provider name enquiry — so a number that belongs to
   * another PulsePay customer is recognised as one, and the customer can be
   * offered the instant, free route instead of paying a bank-transfer fee to
   * reach a wallet next door.
   *
   * The bank is NOT required to ask.
   *
   * This used to return early without one, which meant a customer who typed a
   * PulsePay account number saw no name at all until they had also picked a bank
   * — for a destination where the bank is irrelevant, because the account lives
   * in our own `virtual_accounts` table. The server already handles the bankless
   * case: it checks internal accounts first and, only when the number is not one
   * of ours, replies `needsBank: true` instead of guessing. Web has always called
   * it this way; mobile was the outlier.
   */
  const resolveAccount = async () => {
    if (accountNumber.length !== 10) return;
    // Claim the lookup, so a slower earlier response cannot overwrite this one's result.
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
        // Omitted rather than sent empty: the server treats a missing bank as
        // "internal lookup only, then tell me if you need one", whereas a blank
        // string is a bank code it would try to use.
        ...(bankCode ? { bankCode } : {}),
      });

      // The pair on screen moved on while this was in flight — drop the answer.
      if (resolveRequestToken.current !== token) return;

      /*
       * Not a PulsePay account, and the server needs a bank before it can ask
       * anyone else. Handled explicitly: this field was declared in the response
       * type above but never read, so the bankless call — had it been made — would
       * have fallen through to `verifyFailed` and told the customer their account
       * "could not be confirmed" when in truth nothing had been checked yet.
       */
      if (res.needsBank) {
        setNeedsBank(true);
        return;
      }

      if (res.resolved && res.isInternal) {
        /*
         * Phrased as an offer rather than a correction. The customer is on the
         * bank-transfer screen and there is nothing wrong with the number they
         * typed — it just happens to have a better route.
         */
        setInternalOffer(
          res.isSelf
            ? 'This is your own PulsePay account.'
            : 'This is a PulsePay account — send instantly and free instead?',
        );
        // Trimmed, and only when there is something to set: `handleNext` gates on a
        // non-empty `accountName`, so assigning a blank one produces a screen that
        // shows a confirmed PulsePay match yet refuses to continue.
        const internalName = String(res.accountName ?? '').trim();
        if (internalName) setAccountName(internalName);
        return;
      }
      if (res.resolved) {
        /*
         * `resolved` is not the same as "there is a name".
         *
         * The provider could answer `resolved: true` with an empty `accountName`
         * — a successful call that identified nobody. Falling through to
         * `verifyFailed` would be safe but mute: it states the account could not
         * be confirmed and offers nothing to do about it. A blank name is a failed
         * enquiry, so it gets the error branch and its retry, same as web.
         */
        const name = String(res.accountName ?? '').trim();
        if (!name) {
          setResolveError(
            "We couldn't confirm this account name. Check the number and the bank, then try again.",
          );
          return;
        }
        setAccountName(name);
        // The provider's own name for the institution, when it gives one — it is
        // the name that will appear on the recipient's statement.
        if (res.bankName) setBankName(res.bankName);
        return;
      }
      /*
       * A failed lookup is NOT a name. This previously assigned the literal string
       * "Could not verify" to `accountName`, which then flowed into the confirm
       * screen ("Send ₦5,000 to Could not verify") and was submitted to the
       * backend as the recipient name — so an unverified account could be paid
       * with a placeholder recorded as the beneficiary.
       */
      setVerifyFailed(true);
    } catch (err: unknown) {
      // A stale request's failure is not this request's failure: showing it would
      // put an error under a name that resolved perfectly well.
      if (resolveRequestToken.current !== token) return;
      // Keep the reason on screen with a retry. Silently clearing the field is
      // how a customer ends up staring at a form that will not let them continue
      // and cannot say why.
      setResolveError(toUserMessage(err, 'transfer'));
    } finally {
      // Only the newest lookup owns the spinner. A stale response clearing it would
      // hide the fact that a newer enquiry is still running.
      if (resolveRequestToken.current === token) setVerifyLoading(false);
    }
  };

  /**
   * Run the lookup off the customer's typing — no button to press.
   *
   * Nothing is sent under 10 digits — a partial number cannot resolve, and asking
   * costs a billable provider call and a hit against the endpoint's rate limit. A
   * bank is NOT required: without one the server still checks our own accounts,
   * which is exactly the case that was broken (a PulsePay number showed no name
   * until a bank the transfer would never use had been picked).
   *
   * The 500ms delay matters: `/resolve-account` is rate limited, and firing on
   * every keystroke while somebody corrects the last digit spends the allowance on
   * requests whose answers are already stale.
   *
   * Re-runs whenever either half of the pair changes — the same number at a
   * different bank is a different account, so a previously resolved name must not
   * survive the change.
   */
  useEffect(() => {
    if (accountNumber.length !== 10) {
      // Abandon any in-flight lookup: the number it was asked about is no longer
      // the number on screen, so its answer must not be applied.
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
    // Catch bad amounts on the form, not after the PIN. Mirrors the server's floor
    // and two-decimal rule, and adds a balance check so "more than you have" is said
    // here rather than surfacing as a failed transfer.
    const amountCheck = validateTransferAmount(amount, availableBalance);
    if (!amountCheck.ok) {
      setError(amountCheck.message);
      return;
    }
    /*
     * The destination is one of our own accounts. Continuing would build a
     * bank-transfer request the backend refuses outright (ACCOUNT_IS_INTERNAL),
     * and even if it did not, the customer would be charged a fee to move money
     * between two PulsePay wallets. The free route is one tap above.
     */
    if (internalOffer) {
      setError('This is a PulsePay account — use "Send instantly and free" above to avoid the transfer fee.');
      return;
    }
    setError('');
    // New intent, new key. Generated here rather than per attempt so that a
    // retry of THIS transfer reuses it.
    setIdempotencyKey(newIdempotencyKey());
    setStep('pin');
  };

  /*
   * Two ways to reach this: a typed PIN, or a biometric grant nonce — see the
   * matching note in send-internal.tsx. The client-side `verifyPin` pre-check
   * only makes sense for a typed PIN; a biometric grant was already proved by
   * Face ID and goes straight to the transfer.
   */
  const handlePin = async (pin?: string, biometricAuthorization?: string) => {
    setPinError('');
    setLoading(true);
    try {
      if (pin) {
        const pinCheck = await verifyPin(pin);
        if (!pinCheck.valid) {
          // Surface the backend's own message: it carries the remaining attempts and,
          // on the fourth failure, the 24-hour money-out restriction.
          setPinError(pinCheck.message ?? 'Incorrect PIN');
          setLoading(false);
          return;
        }
      }
      await api.post(
        '/api/transfers/external',
        {
          bankCode,
          accountNumber,
          accountName,
          amount: parseFloat(amount),
          narration: narration || `Transfer to ${accountName}`,
          ...(pin ? { pin } : {}),
          ...(biometricAuthorization ? { biometricAuthorization } : {}),
        },
        { idempotencyKey: idempotencyKey ?? newIdempotencyKey() },
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setStep('success');
    } catch (err: unknown) {
      const view = describeError(err);

      /*
       * A wrong PIN belongs on the PIN pad so it can be retried in place.
       * Everything else is a decision about the transfer itself and gets its own
       * screen — most importantly the unconfirmed case, which must not leave the
       * customer looking at a populated form with a working Send button.
       */
      if (view.action === 'retry' || view.action === 'step-up') {
        setPinError(view.message);
      } else {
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

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {step === 'form' && (
          <View style={styles.section}>
            {/* Bank selector */}
            <View style={{ gap: 6 }}>
              <Text style={[styles.inputLabel, { color: colors.mutedForeground }]}>Bank</Text>
              <TouchableOpacity
                style={[styles.selector, { borderColor: colors.border, backgroundColor: colors.card, borderRadius: colors.radius }]}
                onPress={() => setShowBankPicker(!showBankPicker)}
              >
                <Text style={[{ color: bankCode ? colors.foreground : colors.mutedForeground, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 }]}>
                  {bankName || 'Select bank'}
                </Text>
                <Feather name="chevron-down" size={18} color={colors.mutedForeground} />
              </TouchableOpacity>
              {showBankPicker && (
                <View style={[styles.bankPanel, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
                  {/* Search — the provider returns hundreds of banks; scrolling to find
                      one is the difference between a 2-second and a 30-second transfer. */}
                  <View style={[styles.bankSearch, { borderBottomColor: colors.border }]}>
                    <Feather name="search" size={16} color={colors.mutedForeground} />
                    <TextInput
                      value={bankQuery}
                      onChangeText={setBankQuery}
                      placeholder="Search bank name"
                      placeholderTextColor={colors.mutedForeground}
                      autoFocus
                      autoCorrect={false}
                      style={[styles.bankSearchInput, { color: colors.foreground }]}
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
                    /* A failed provider list is recoverable in place — the old screen
                       showed an empty picker with no way forward, which is what
                       "sometimes the banks don't load" was. */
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
                    <ScrollView style={styles.bankList} nestedScrollEnabled keyboardShouldPersistTaps="handled">
                      {filteredBanks.map((b) => (
                        <TouchableOpacity
                          key={b.code}
                          style={[styles.bankItem, { borderBottomColor: colors.border }]}
                          onPress={() => {
                            setBankCode(b.code);
                            setBankName(b.name);
                            setShowBankPicker(false);
                            setBankQuery('');
                          }}
                        >
                          <Text style={[styles.bankName, { color: colors.foreground }]}>{b.name}</Text>
                        </TouchableOpacity>
                      ))}
                    </ScrollView>
                  )}
                </View>
              )}
            </View>

            <FormInput
              label="Account number"
              placeholder="0000000000"
              value={accountNumber}
              onChangeText={(t) => setAccountNumber(t.replace(/\D/g, '').slice(0, 10))}
              keyboardType="number-pad"
              leftIcon={<Feather name="hash" size={16} color={colors.mutedForeground} />}
              rightIcon={
                verifyLoading ? (
                  <Feather name="loader" size={16} color={colors.mutedForeground} />
                ) : accountName ? (
                  <Feather name="check" size={16} color={colors.success} />
                ) : null
              }
            />

            {/*
              Prior recipients, surfaced as the number is typed.

              Shown only while the customer is still typing (no confirmed name yet)
              and the digits so far match someone they have paid before. Tapping a
              suggestion fills the number, the bank and the name at once — the whole
              point of "their account may start with the number without typing
              everything".
            */}
            {beneficiaryMatches.length > 0 && (
              <View style={[styles.beneList, { borderColor: colors.border, borderRadius: colors.radius, backgroundColor: colors.card }]}>
                {beneficiaryMatches.map((b) => (
                  <TouchableOpacity
                    key={`${b.recipientAccountNumber}:${b.recipientBankCode}`}
                    style={[styles.beneItem, { borderBottomColor: colors.border }]}
                    onPress={() => pickBeneficiary(b)}
                  >
                    <View style={[styles.beneAvatar, { backgroundColor: `${colors.primary}18` }]}>
                      <Feather name="user" size={14} color={colors.primary} />
                    </View>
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

            {/*
              Every state of a lookup that now runs by itself.

              Because there is no button to press, the screen has to narrate: it is
              working, this is the name, or this is why it stopped. An empty space
              where the name should be reads as a broken app.
            */}
            {verifyLoading ? (
              <View style={styles.resolvingRow}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={[styles.verifiedText, { color: colors.mutedForeground }]}>
                  Checking account name…
                </Text>
              </View>
            ) : resolveError ? (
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
                  title="Send instantly and free"
                  /* The number travels with them: making the customer retype the
                     ten digits they just typed is a second chance to mistype. */
                  onPress={() =>
                    router.replace({ pathname: '/send-internal', params: { account: accountNumber } })
                  }
                />
              </View>
            ) : accountName ? (
              <View style={[styles.verifiedRow, { backgroundColor: `${colors.success}12`, borderRadius: 8 }]}>
                <Feather name="user-check" size={14} color={colors.success} />
                <Text style={[styles.verifiedText, { color: colors.success }]}>{accountName}</Text>
              </View>
            ) : verifyFailed ? (
              <Banner
                tone="warning"
                message="We could not confirm this account. Check the account number and the bank before continuing."
              />
            ) : needsBank ? (
              /* Say what is still needed. Not what the account is not — the
                 customer chose Bank Transfer, so being told this "isn't a PulsePay
                 account" is noise that reads as a rejection.

                 Driven by the server's `needsBank` rather than by `!bankCode`, so it
                 appears only after the internal lookup has come back empty. Before
                 that it would be actively wrong: a PulsePay number resolves with no
                 bank at all, and telling that customer to pick one is the bug. */
              <Text style={[styles.hintText, { color: colors.mutedForeground }]}>
                Select the recipient's bank and we'll confirm the account name.
              </Text>
            ) : null}

            <FormInput
              label="Amount (₦)"
              placeholder="0.00"
              value={amount}
              onChangeText={(t) => setAmount(t.replace(/[^0-9.]/g, ''))}
              keyboardType="decimal-pad"
              leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
            />
            {/* Show the ceiling before they hit it, rather than only in an error. */}
            {availableBalance !== null && (
              <Text style={[styles.hintText, { color: colors.mutedForeground }]}>
                Balance: {formatNaira(availableBalance)}
              </Text>
            )}

            <FormInput
              label="Narration (optional)"
              placeholder="What's this for?"
              value={narration}
              onChangeText={setNarration}
              leftIcon={<Feather name="message-square" size={16} color={colors.mutedForeground} />}
            />

            {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
            <Button title="Continue" onPress={handleNext} />
          </View>
        )}

        {step === 'pin' && (
          <PinStepUp
            title="Confirm with your transaction PIN"
            summary={`Send ${formatNaira(parseFloat(amount || '0'))} to ${accountName}.`}
            onComplete={(pin) => handlePin(pin)}
            biometricScope="transfer"
            onBiometricAuthorized={(nonce) => handlePin(undefined, nonce)}
            error={pinError}
            loading={loading}
          />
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

            {/*
              Returning to the form is only offered when the outcome is genuinely
              a non-event. If the money may have moved, the only route out is the
              transaction history — re-showing the form is how a double send
              happens.
            */}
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

        {step === 'success' && (
          <View style={styles.successContainer}>
            <View style={[styles.successIcon, { backgroundColor: `${colors.success}18` }]}>
              <Feather name="check-circle" size={48} color={colors.success} />
            </View>
            <Text style={[styles.successTitle, { color: colors.foreground }]}>Transfer Sent!</Text>
            <Text style={[styles.successSub, { color: colors.mutedForeground }]}>
              {formatNaira(parseFloat(amount))} sent to {accountName}
            </Text>
            <Button title="Done" onPress={() => router.replace('/(tabs)')} style={{ marginTop: 16 }} />
          </View>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 16 },
  section: { gap: 14 },
  inputLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
  selector: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', height: 50, paddingHorizontal: 14, borderWidth: 1.5 },
  bankPanel: { borderWidth: 1, overflow: 'hidden' },
  bankSearch: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, height: 46, borderBottomWidth: StyleSheet.hairlineWidth },
  bankSearchInput: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, paddingVertical: 0 },
  bankState: { alignItems: 'center', justifyContent: 'center', gap: 10, paddingVertical: 24, paddingHorizontal: 16 },
  bankStateText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, textAlign: 'center' },
  bankList: { maxHeight: 220 },
  bankItem: { padding: 14, borderBottomWidth: StyleSheet.hairlineWidth },
  bankName: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  beneList: { borderWidth: 1, overflow: 'hidden' },
  beneItem: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  beneAvatar: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  beneName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  beneMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 1 },
  verifiedRow: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 10 },
  resolvingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 2 },
  verifiedText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  hintText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  successContainer: { alignItems: 'center', gap: 12, paddingTop: 40, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center' },
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});
