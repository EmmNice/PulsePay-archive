import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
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
import { api, formatNaira, newIdempotencyKey } from '@/lib/api';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { PinStepUp } from '@/components/PinStepUp';
import { Banner } from '@/components/StateViews';
import { useMoneyError, type MoneyErrorView } from '@/hooks/useMoneyError';
import { toUserMessage } from '@/lib/errors';
import type { Bank } from '@/lib/types';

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
  const describeError = useMoneyError('transfer');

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
  });

  const banks = banksQ.data ?? [];

  /**
   * Resolve the account name from the number and the bank.
   *
   * Goes through `/api/transfers/resolve-account` rather than
   * `/verify-account`, because that endpoint checks PulsePay's own accounts
   * before spending a provider name enquiry — so a number that belongs to
   * another PulsePay customer is recognised as one, and the customer can be
   * offered the instant, free route instead of paying a bank-transfer fee to
   * reach a wallet next door.
   */
  const resolveAccount = async () => {
    if (accountNumber.length !== 10 || !bankCode) return;
    setVerifyLoading(true);
    setAccountName('');
    setVerifyFailed(false);
    setResolveError('');
    setInternalOffer(null);
    try {
      const res = await api.post<{
        resolved?: boolean;
        isInternal?: boolean;
        isSelf?: boolean;
        accountName?: string;
        bankName?: string | null;
        needsBank?: boolean;
        message?: string;
      }>('/api/transfers/resolve-account', { accountNumber, bankCode });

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
        setAccountName(res.accountName ?? '');
        return;
      }
      if (res.resolved && res.accountName) {
        setAccountName(res.accountName);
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
      // Keep the reason on screen with a retry. Silently clearing the field is
      // how a customer ends up staring at a form that will not let them continue
      // and cannot say why.
      setResolveError(toUserMessage(err, 'transfer'));
    } finally {
      setVerifyLoading(false);
    }
  };

  /**
   * Run the lookup off the customer's typing — no button to press.
   *
   * Nothing is sent until there are 10 digits AND a bank, because the provider's
   * name enquiry needs both. The 500ms delay matters: `/resolve-account` is rate
   * limited, and firing on every keystroke while somebody corrects the last digit
   * spends the allowance on requests whose answers are already stale.
   *
   * Re-runs whenever either half of the pair changes — the same number at a
   * different bank is a different account, so a previously resolved name must not
   * survive the change.
   */
  useEffect(() => {
    if (accountNumber.length !== 10 || !bankCode) {
      setAccountName('');
      setVerifyFailed(false);
      setResolveError('');
      setInternalOffer(null);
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
                <ScrollView style={[styles.bankList, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]} nestedScrollEnabled>
                  {banks.map((b) => (
                    <TouchableOpacity
                      key={b.code}
                      style={[styles.bankItem, { borderBottomColor: colors.border }]}
                      onPress={() => {
                        setBankCode(b.code);
                        setBankName(b.name);
                        setShowBankPicker(false);
                      }}
                    >
                      <Text style={[styles.bankName, { color: colors.foreground }]}>{b.name}</Text>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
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
            ) : accountNumber.length === 10 && !bankCode ? (
              /* Say what is still needed. Not what the account is not — the
                 customer chose Bank Transfer, so being told this "isn't a PulsePay
                 account" is noise that reads as a rejection. */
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
  bankList: { maxHeight: 200, borderWidth: 1 },
  bankItem: { padding: 14, borderBottomWidth: StyleSheet.hairlineWidth },
  bankName: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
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
