import React, { useEffect, useMemo, useState } from 'react';
import {
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, newIdempotencyKey, BILL_REQUEST_TIMEOUT_MS } from '@/lib/api';
import { describePinOutcome } from '@/lib/pinOutcome';
import { CurrencyInput } from '@/components/CurrencyInput';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';
import { AutoRenewToggle } from '@/components/AutoRenewToggle';
import {
  buildAutoRenewPayload,
  createAutoRenewSubscription,
  cadencePhrase,
  cadenceShort,
  describeDate,
  describeFirstRenewal,
  type AutoRenewFrequency,
  type AutoRenewStartMode,
} from '@/lib/autoRenew';
import { PinStepUp } from '@/components/PinStepUp';
import { LockDatePicker } from '@/components/LockDatePicker';
import { attemptTxnBiometricAuthorization } from '@/lib/biometricPinAuth';
import { CustomerVerifyBar } from '@/components/CustomerVerifyBar';
import { ProviderMark } from '@/components/ProviderMark';
import { DISCO_BRANDS } from '@/lib/providerBrands';
import { isIndeterminateOutcome, pinErrorText } from '@/lib/errors';
import { displayableMeterToken, isPlaceholderMeterToken } from '@/lib/meterToken';
import { UnconfirmedDebit } from '@/components/UnconfirmedDebit';
import { PurchaseResult } from '@/components/PurchaseResult';
import { ScheduleResult } from '@/components/ScheduleResult';
import { useUtilityFee } from '@/hooks/useUtilityFee';
import { canQuoteTotal, utilityCharge } from '@workspace/money-rules';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import {
  describePurchaseOutcome,
  describeRefundedError,
  shouldCelebrate,
  type PurchaseOutcome,
  type PurchaseResponse,
} from '@/lib/purchaseOutcome';

const DISCOS = DISCO_BRANDS;

function ElectricityScreen() {
  const colors = useColors();
  const queryClient = useQueryClient();
  const insets = useSafeAreaInsets();
  const [disco, setDisco] = useState('');
  const [meterType, setMeterType] = useState<'prepaid' | 'postpaid'>('prepaid');
  const [meterNumber, setMeterNumber] = useState('');
  const [verifiedName, setVerifiedName] = useState<string | null>(null);
  const [verifyState, setVerifyState] = useState<'idle' | 'checking' | 'found' | 'not_found' | 'unavailable'>('idle');
  const verificationBlocks = verifyState === 'checking' || verifyState === 'not_found';

  const [amount, setAmount] = useState('');
  const utilityFee = useUtilityFee('electricity', disco);
  const payableTotal = useMemo(() => {
    const base = parseFloat(amount);
    if (!Number.isFinite(base) || base <= 0) return null;
    if (!canQuoteTotal(utilityFee.fee)) return null;
    return utilityCharge(base, utilityFee.fee).total;
  }, [amount, utilityFee.fee]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [outcome, setOutcome] = useState<PurchaseOutcome | null>(null);
  const [receiptTx, setReceiptTx] = useState<PurchaseResponse | null>(null);
  const [step, setStep] = useState<'form' | 'pin'>('form');
  const [pinError, setPinError] = useState('');
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const { automate: automateParam } = useLocalSearchParams<{ automate?: string }>();
  const automate = typeof automateParam === 'string' && automateParam.length > 0;

  const [autoRenew, setAutoRenew] = useState(automate);
  const [autoRenewFrequency, setAutoRenewFrequency] = useState<AutoRenewFrequency>('monthly');
  const [autoRenewError, setAutoRenewError] = useState('');
  const [firstPaymentAt, setFirstPaymentAt] = useState<Date | null>(null);
  const [datePickerOpen, setDatePickerOpen] = useState(false);
  const [autoRenewStart, setAutoRenewStart] = useState<AutoRenewStartMode>(
    automate ? 'later' : 'now',
  );
  const [scheduleStep, setScheduleStep] = useState<'idle' | 'pin' | 'done'>('idle');
  const [scheduleError, setScheduleError] = useState('');
  const [scheduling, setScheduling] = useState(false);

  const scheduleOnly = autoRenew && autoRenewStart === 'later';

  useEffect(() => {
    if (!automateParam) return;
    setAutoRenew(true);
    setAutoRenewStart('later');
  }, [automateParam]);
  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<{ balance: string }>('/api/wallet'),
    retry: false,
    staleTime: 30_000,
  });
  const [token, setToken] = useState('');
  const [tokenPending, setTokenPending] = useState(false);

  const handlePay = () => {
    if (!disco) { setError('Select a DisCo'); return; }
    if (!meterNumber.trim()) { setError('Enter meter number'); return; }
    const amt = parseFloat(amount);
    if (!amt || amt < 500) { setError('Minimum amount is ₦500'); return; }
    setError('');
    setPinError('');
    if (scheduleOnly) {
      setScheduleError('');
      setScheduleStep('pin');
      return;
    }
    setReviewOpen(true);
  };

  const createAutoRenew = async (pin?: string) => {
    const payload = buildAutoRenewPayload({
      billerKind: 'electricity',
      name: `${disco ?? 'Electricity'} ${meterType}`.trim(),
      amount: parseFloat(amount || '0'),
      frequency: autoRenewFrequency,
      params: { provider: disco ?? '', meterNumber, meterType },
    });
    if (!payload) {
      setAutoRenewError('Your payment went through, but the repeat could not be set up.');
      return;
    }
    const result = await createAutoRenewSubscription({
      payload,
      pin,
      mintGrant: async (amt, prompt) => {
        const grant = await attemptTxnBiometricAuthorization('transfer', prompt, amt);
        return grant.ok ? grant.nonce : null;
      },
      post: (body) =>
        api.post('/api/subscriptions', body, { idempotencyKey: newIdempotencyKey() }),
    });
    if (result.ok) void queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
    else setAutoRenewError(result.reason);
  };

  const submitSchedule = async (pin?: string, biometricAuthorization?: string) => {
    setScheduleError('');
    setScheduling(true);
    try {
      const payload = buildAutoRenewPayload({
        billerKind: 'electricity',
        name: `${disco ?? 'Electricity'} ${meterType}`.trim(),
        amount: parseFloat(amount || '0'),
        frequency: autoRenewFrequency,
        firstPaymentAt,
        params: { provider: disco ?? '', meterNumber, meterType },
      });
      if (!payload) {
        setScheduleError('Choose a disco, meter and amount first.');
        return;
      }
      const result = await createAutoRenewSubscription({
        payload,
        pin,
        biometricAuthorization,
        mintGrant: async (amt, prompt) => {
          const grant = await attemptTxnBiometricAuthorization('transfer', prompt, amt);
          return grant.ok ? grant.nonce : null;
        },
        post: (body) =>
          api.post('/api/subscriptions', body, { idempotencyKey: newIdempotencyKey() }),
      });
      if (!result.ok) {
        setScheduleError(result.reason);
        return;
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      void queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
      setScheduleStep('done');
    } finally {
      setScheduling(false);
    }
  };

  const submitPayment = async (pin?: string, biometricAuthorization?: string) => {
    const amt = parseFloat(amount);
    setPinError('');
    setLoading(true);
    try {
      const res = await api.post<PurchaseResponse & { token?: string; tokenPending?: boolean }>('/api/electricity/pay', {
        disco,
        meterNumber: meterNumber.trim(),
        type: meterType,
        amount: String(amt),
        ...(pin ? { pin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      }, { timeoutMs: BILL_REQUEST_TIMEOUT_MS });
      const purchaseOutcome = describePurchaseOutcome(
        res,
        `\u20a6${amt} electricity for meter ${meterNumber.trim()}`,
      );
      if (shouldCelebrate(purchaseOutcome)) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
      const usableToken = displayableMeterToken(res?.token) ?? '';
      setToken(usableToken);
      setTokenPending(res?.tokenPending === true || (!usableToken && isPlaceholderMeterToken(res?.token) && !!String(res?.token ?? '').trim()));
      if (autoRenew && shouldCelebrate(purchaseOutcome)) {
        await createAutoRenew(pin);
      }

      setReceiptTx(res);
      setOutcome(purchaseOutcome);
    } catch (err: unknown) {
      if (isIndeterminateOutcome(err)) {
        setStep('form');
        setUnconfirmed(true);
        return;
      }
      const refunded = describeRefundedError(err, `\u20a6${amt} electricity for meter ${meterNumber.trim()}`);
      if (refunded) {
        setReceiptTx(null);
        setOutcome(refunded);
        return;
      }
      const outcome = describePinOutcome(err);
      if (outcome.keepPinOpen) {
        setPinError(pinErrorText(outcome));
        if (outcome.sendToPinSetup) {
          setStep('form');
          router.push('/(auth)/pin-setup');
        }
        return;
      }
      setStep('form');
      setError(outcome.message);
    } finally {
      setLoading(false);
    }
  };

  if (scheduleStep === 'done') {
    return (
      <ScheduleResult
        summary={`${disco ?? 'electricity'} meter ${meterNumber}`}
        amount={payableTotal ?? parseFloat(amount || '0')}
        firstPayment={
          firstPaymentAt ? describeDate(firstPaymentAt) : describeFirstRenewal(new Date(), autoRenewFrequency)
        }
        cadence={autoRenewFrequency}
      />
    );
  }

  if (scheduleStep === 'pin') {
    return (
      <PinStepUp
        summary={`Repeat \u20a6${parseFloat(amount || '0').toLocaleString()} to ${
          disco ?? 'your meter'
        } ${cadencePhrase(autoRenewFrequency)}`}
        note={`First payment ${
          firstPaymentAt ? describeDate(firstPaymentAt) : describeFirstRenewal(new Date(), autoRenewFrequency)
        }. Nothing is charged today.`}
        onComplete={(pin) => void submitSchedule(pin)}
        onBack={() => setScheduleStep('idle')}
        biometricScope="transfer"
        onBiometricAuthorized={(nonce) => void submitSchedule(undefined, nonce)}
        error={scheduleError}
        loading={scheduling}
      />
    );
  }

  if (outcome) {
    return (
      <PurchaseResult outcome={outcome} transaction={receiptTx}>
        {}
        {autoRenewError ? (
          <View
            style={[
              styles.autoRenewNotice,
              { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius },
            ]}
          >
            <Feather name="alert-circle" size={15} color={colors.mutedForeground} />
            <Text style={[styles.autoRenewNoticeText, { color: colors.mutedForeground }]}>
              {autoRenewError} You can set it up from Subscriptions.
            </Text>
          </View>
        ) : null}
        {token ? (
          <View style={[styles.tokenBox, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
            <Text style={[styles.tokenLabel, { color: colors.mutedForeground }]}>Your token</Text>
            <Text style={[styles.token, { color: colors.primary }]}>{token}</Text>
          </View>
        ) : tokenPending ? (
          <View style={[styles.tokenBox, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
            <Text style={[styles.tokenLabel, { color: colors.mutedForeground }]}>Your token</Text>
            <Text style={[styles.tokenPendingText, { color: colors.mutedForeground }]}>
              Your disco has not issued it yet. It usually follows within a few minutes — we will
              email it as soon as it arrives.
            </Text>
          </View>
        ) : null}
      </PurchaseResult>
    );
  }

  if (unconfirmed) {
    return <UnconfirmedDebit what={`Electricity for meter ${meterNumber}`} />;
  }

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}><Feather name="x" size={22} color={colors.foreground} /></TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Electricity</Text>
        <View style={{ width: 32 }} />
      </View>

      {}
      {}
      <KeyboardAwareScrollViewCompat
        style={styles.flex}
        contentContainerStyle={styles.content}
        bottomOffset={140}
        showsVerticalScrollIndicator={false}
      >
        {}
        {automate ? (
          <View
            style={[
              styles.automateBanner,
              { backgroundColor: `${colors.primary}14`, borderColor: colors.primary, borderRadius: colors.radius },
            ]}
          >
            <Feather name="repeat" size={16} color={colors.primary} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.automateTitle, { color: colors.foreground }]}>
                Setting up a repeat payment
              </Text>
              <Text style={[styles.automateBody, { color: colors.mutedForeground }]}>
                Choose the disco, enter the meter number and the amount. Nothing is charged today — the first payment is next month, and you can
                switch it to today lower down.
              </Text>
            </View>
          </View>
        ) : null}

        {}
        <View style={{ gap: 8 }}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Meter Type</Text>
          <View style={styles.typeRow}>
            {(['prepaid', 'postpaid'] as const).map((t) => (
              <TouchableOpacity key={t} style={[styles.typeBtn, { borderColor: meterType === t ? colors.primary : colors.border, backgroundColor: meterType === t ? `${colors.primary}12` : colors.card, borderRadius: 10 }]} onPress={() => setMeterType(t)}>
                <Text style={[styles.typeText, { color: meterType === t ? colors.primary : colors.foreground }]}>{t === 'prepaid' ? 'Prepaid' : 'Postpaid'}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        {}
        <View style={{ gap: 8 }}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Distribution Company</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={styles.discoRow}>
              {DISCOS.map((d) => {
                const active = disco === d.id;
                return (
                  <TouchableOpacity
                    key={d.id}
                    style={[
                      styles.discoBtn,
                      {
                        borderColor: active ? colors.primary : colors.border,
                        borderWidth: active ? 2 : 1.5,
                        backgroundColor: active ? `${colors.primary}1F` : colors.card,
                        borderRadius: colors.radius,
                      },
                    ]}
                    onPress={() => setDisco(d.id)}
                    activeOpacity={0.85}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                  >
                    <ProviderMark id={d.id} kind="disco" size={30} />
                    <Text style={[styles.discoText, { color: active ? colors.primary : colors.foreground, fontFamily: active ? 'PlusJakartaSans_700Bold' : 'PlusJakartaSans_500Medium' }]}>{d.label}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </ScrollView>
        </View>

        {}
        <CustomerVerifyBar
          label="Meter number"
          placeholder="0123456789"
          value={meterNumber}
          onChangeText={(t) => setMeterNumber(t.replace(/\D/g, ''))}
          kind="electricity"
          productKey={disco ? `${disco}:${meterType}` : null}
          onVerified={setVerifiedName}
          onStateChange={setVerifyState}
        />
        {}
        <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Amount</Text>
        <CurrencyInput
          placeholder="1000"
          value={amount}
          onChangeValue={setAmount}
          testID="electricity-amount"
        />

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
        <AutoRenewToggle
          enabled={autoRenew}
          onToggle={setAutoRenew}
          frequency={autoRenewFrequency}
          onFrequencyChange={setAutoRenewFrequency}
          amount={payableTotal ?? parseFloat(amount || '0')}
          firstRenewal={describeFirstRenewal(new Date(), autoRenewFrequency)}
          startMode={autoRenewStart}
          onStartModeChange={setAutoRenewStart}
          customFirstPayment={firstPaymentAt ? describeDate(firstPaymentAt) : null}
          onPickDate={() => setDatePickerOpen(true)}
          summary={disco && meterNumber ? `${disco} · meter ${meterNumber}` : null}
          unavailableReason={!disco || !meterNumber || !meterType || !(parseFloat(amount || '0') > 0) ? 'incomplete' : null}
        />

      </KeyboardAwareScrollViewCompat>

      {}
      <View
        style={[
          styles.ctaBar,
          {
            backgroundColor: colors.background,
            borderTopColor: colors.border,
            paddingBottom: Math.max(insets.bottom, 12) + 28,
          },
        ]}
      >
        {}
        {}
        {}
        <Button
          title={
            scheduleOnly
              ?
                parseFloat(amount || '0') > 0
                ?
                  `Schedule ₦${(payableTotal ?? parseFloat(amount || '0')).toLocaleString()} ${cadenceShort(autoRenewFrequency)}`
                : 'Enter an amount to schedule'
              : payableTotal !== null
                ? `Pay ₦${payableTotal.toLocaleString()}`
                : 'Pay Electricity Bill'
          }
          onPress={handlePay}
          loading={loading}
          size="lg"
          disabled={verificationBlocks}
        />
        {verificationBlocks ? (
          <Text style={[styles.gateNote, { color: colors.mutedForeground }]} numberOfLines={2}>
            {verifyState === 'checking'
              ? 'Checking the name on this meter…'
              : "We could not find this meter. Check the digits — money sent to the wrong one cannot be recovered."}
          </Text>
        ) : null}
      </View>

      {}
      <LockDatePicker
        visible={datePickerOpen}
        onClose={() => setDatePickerOpen(false)}
        min={(() => {
          const t = new Date();
          t.setDate(t.getDate() + 1);
          return t;
        })()}
        max={(() => {
          const y = new Date();
          y.setFullYear(y.getFullYear() + 1);
          return y;
        })()}
        initial={firstPaymentAt}
        onConfirm={(date) => {
          setFirstPaymentAt(date);
          setAutoRenewStart('later');
          setDatePickerOpen(false);
        }}
      />

      <CheckoutSheet
        visible={reviewOpen}
        onClose={() => { setReviewOpen(false); setPinError(''); }}
        onAuthorize={(pin) => void submitPayment(pin)}
        biometricScope="transfer"
        onBiometricAuthorized={(nonce) => void submitPayment(undefined, nonce)}
        processing={loading}
        error={pinError}
        amount={parseFloat(amount || '0')}
        productName={`${disco} · Electricity`}
        brandId={disco ?? undefined}
        brandKind="disco"
        utilityFee={canQuoteTotal(utilityFee.fee) ? utilityFee.fee : undefined}
        utilityFeeUnavailable={utilityFee.unavailable}
        onRetryUtilityFee={utilityFee.refetch}
        rows={[
          { label: 'Meter number', value: meterNumber },
          ...(verifiedName ? [{ label: 'Account name', value: verifiedName }] : []),
        ]}
        sourceBalance={walletQ.data ? parseFloat(String(walletQ.data.balance)) : undefined}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  automateBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    padding: 14,
    borderWidth: 1.5,
  },
  automateTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  automateBody: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 17,
    marginTop: 2,
  },

  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  content: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 16, gap: 14, flexGrow: 1 },
  sectionLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  typeRow: { flexDirection: 'row', gap: 10 },
  typeBtn: { flex: 1, paddingVertical: 12, borderWidth: 1.5, alignItems: 'center' },
  typeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  discoRow: { flexDirection: 'row', gap: 10 },
  discoBtn: {
    alignItems: 'center',
    gap: 8,
    width: 104,
    paddingHorizontal: 12,
    paddingVertical: 14,
    borderWidth: 1.5,
    shadowOpacity: 0.05,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 1,
  },
  discoText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, textAlign: 'center' },
  ctaBar: {
    paddingHorizontal: 20,
    paddingTop: 12,
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  gateNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17, textAlign: 'center' },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  successContainer: { flex: 1, alignItems: 'center', gap: 12, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  successTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 26, letterSpacing: 0 },
  tokenBox: { width: '100%', padding: 16, alignItems: 'center', borderWidth: 1 },
  autoRenewNotice: {
    width: '100%',
    padding: 14,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    marginTop: 12,
  },
  autoRenewNoticeText: {
    flex: 1,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12.5,
    lineHeight: 18,
  },
  tokenLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginBottom: 4 },
  token: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20, letterSpacing: 2 },
  tokenPendingText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19, textAlign: 'center' },
});

export default function ElectricityScreenRoute() {
  return <ElectricityScreen key={useScreenInstance('/electricity')} />;
}
