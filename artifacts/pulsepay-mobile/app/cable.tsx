import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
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
import { ScheduleResult } from '@/components/ScheduleResult';
import { attemptTxnBiometricAuthorization } from '@/lib/biometricPinAuth';
import { CustomerVerifyBar } from '@/components/CustomerVerifyBar';
import { useUtilityFee } from '@/hooks/useUtilityFee';
import { useBillerCatalogue, packageName } from '@/hooks/useBillerCatalogue';
import { isPackagePurchasable, packageUnavailableLabel } from '@/lib/packageAvailability';
import { canQuoteTotal, utilityCharge } from '@workspace/money-rules';
import { ProviderMark } from '@/components/ProviderMark';
import { CABLE_BRANDS } from '@/lib/providerBrands';
import { isIndeterminateOutcome, pinErrorText } from '@/lib/errors';
import { UnconfirmedDebit } from '@/components/UnconfirmedDebit';
import { PurchaseResult } from '@/components/PurchaseResult';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import {
  describePurchaseOutcome,
  describeRefundedError,
  shouldCelebrate,
  type PurchaseOutcome,
  type PurchaseResponse,
} from '@/lib/purchaseOutcome';

const PROVIDERS = CABLE_BRANDS;

function CableScreen() {
  const colors = useColors();
  const queryClient = useQueryClient();
  const insets = useSafeAreaInsets();
  const [provider, setProvider] = useState('DSTV');
  const [smartcardNumber, setSmartcardNumber] = useState('');
  const [verifiedName, setVerifiedName] = useState<string | null>(null);
  const utilityFee = useUtilityFee('cable', provider);
  const catalogue = useBillerCatalogue('cable');
  const [verifyState, setVerifyState] = useState<'idle' | 'checking' | 'found' | 'not_found' | 'unavailable'>('idle');
  const verificationBlocks = verifyState === 'checking' || verifyState === 'not_found';

  const [planName, setPlanName] = useState('');
  const [planAmount, setPlanAmount] = useState(0);
  const payableTotal = useMemo(() => {
    if (!planAmount || planAmount <= 0) return null;
    if (!canQuoteTotal(utilityFee.fee)) return null;
    return utilityCharge(planAmount, utilityFee.fee).total;
  }, [planAmount, utilityFee.fee]);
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

  const handlePay = () => {
    if (!smartcardNumber.trim()) { setError('Enter smartcard number'); return; }
    if (!planName) { setError('Select a package'); return; }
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
      billerKind: 'cable',
      name: `${providerLabel} ${planLabel}`.trim(),
      amount: planAmount,
      frequency: autoRenewFrequency,
      params: { provider: provider ?? '', planName, smartcardNumber },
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
        billerKind: 'cable',
        name: `${providerLabel} ${selectedPackage ? packageName(selectedPackage) : planName}`.trim(),
        amount: planAmount,
        frequency: autoRenewFrequency,
        firstPaymentAt,
        params: { provider: provider ?? '', planName, smartcardNumber },
      });
      if (!payload) {
        setScheduleError('Choose a provider, package and smartcard first.');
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
    setPinError('');
    setLoading(true);
    try {
      const res = await api.post<PurchaseResponse>('/api/cable/pay', {
        provider,
        smartcardNumber: smartcardNumber.trim(),
        planName,
        amount: String(planAmount),
        ...(pin ? { pin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      }, { timeoutMs: BILL_REQUEST_TIMEOUT_MS });
      const purchaseOutcome = describePurchaseOutcome(
        res,
        `${providerLabel} ${planLabel} for smartcard ${smartcardNumber.trim()}`,
      );
      if (shouldCelebrate(purchaseOutcome)) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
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
      const refunded = describeRefundedError(err, `${providerLabel} ${planLabel} for smartcard ${smartcardNumber.trim()}`);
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

  const providerLabel = PROVIDERS.find((p) => p.id === provider)?.label ?? provider;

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
      </PurchaseResult>
    );
  }

  const packages = catalogue.packagesFor(provider);
  // Everything the storefront knows about, including what cannot be bought today. `packages` stays the
  // buyable set, so selection, pricing and the confirm step are unchanged.
  const listings = catalogue.listingsFor(provider);

  const selectedPackage = packages.find((p) => p.planName === planName) ?? null;
  const planLabel = selectedPackage ? packageName(selectedPackage) : planName;

  const autoRenewBlock = (
    <AutoRenewToggle
      enabled={autoRenew}
      onToggle={setAutoRenew}
      frequency={autoRenewFrequency}
      onFrequencyChange={setAutoRenewFrequency}
      amount={payableTotal ?? planAmount}
      firstRenewal={describeFirstRenewal(new Date(), autoRenewFrequency)}
      startMode={autoRenewStart}
      onStartModeChange={setAutoRenewStart}
      customFirstPayment={firstPaymentAt ? describeDate(firstPaymentAt) : null}
      onPickDate={() => setDatePickerOpen(true)}
      summary={planName && smartcardNumber ? `${providerLabel} ${planLabel} on ${smartcardNumber}` : null}
      unavailableReason={!provider || !planName || !smartcardNumber || !(planAmount > 0) ? 'incomplete' : null}
    />
  );

  if (scheduleStep === 'done') {
    return (
      <ScheduleResult
        summary={`${providerLabel} ${planLabel} on ${smartcardNumber}`}
        amount={payableTotal ?? planAmount}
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
        summary={`Repeat ${providerLabel} ${planLabel} ${cadencePhrase(autoRenewFrequency)}`}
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

  if (unconfirmed) {
    return <UnconfirmedDebit what={`${providerLabel} for ${smartcardNumber}`} />;
  }

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}><Feather name="x" size={22} color={colors.foreground} /></TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Cable TV</Text>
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
                Choose the provider, enter the smartcard number and pick a package. Nothing is charged today — the first payment is next month, and you can
                switch it to today lower down.
              </Text>
            </View>
          </View>
        ) : null}

        <View style={{ gap: 8 }}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Provider</Text>
          <View style={styles.providerRow}>
            {PROVIDERS.map((p) => {
              const active = provider === p.id;
              return (
                <TouchableOpacity
                  key={p.id}
                  style={[
                    styles.providerBtn,
                    {
                      borderColor: active ? p.bg : colors.border,
                      borderWidth: active ? 2 : 1.5,
                      backgroundColor: active ? `${p.bg}1F` : colors.card,
                      borderRadius: colors.radius,
                    },
                  ]}
                  onPress={() => { setProvider(p.id); setPlanName(''); setPlanAmount(0); }}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                >
                  <ProviderMark id={p.id} kind="cable" size={30} />
                  <Text style={[styles.providerText, { color: active ? p.bg : colors.foreground, fontFamily: active ? 'PlusJakartaSans_700Bold' : 'PlusJakartaSans_600SemiBold' }]}>{p.label}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        {}
        <CustomerVerifyBar
          label="Smartcard / IUC number"
          placeholder="1234567890"
          value={smartcardNumber}
          onChangeText={(t) => setSmartcardNumber(t.replace(/\D/g, ''))}
          kind="cable"
          productKey={provider && planName ? `${provider}:${planName}` : provider || null}
          onVerified={setVerifiedName}
          onStateChange={setVerifyState}
        />

        {}
        {automate ? autoRenewBlock : null}

        <View style={{ gap: 8 }}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Package</Text>
          {}
          {/*
            * Both states key off `listings`, not `packages`. A biller whose every bouquet is unpriced
            * has no buyable packages but plenty to show, and telling that customer "no packages
            * available" while withholding the list — and the reason — is the behaviour being fixed.
            */}
          {catalogue.loading && listings.length === 0 ? (
            <View style={[styles.catalogueState, { borderColor: colors.border, backgroundColor: colors.card }]}>
              <ActivityIndicator size="small" color={colors.primary} />
              <Text style={[styles.catalogueStateText, { color: colors.mutedForeground }]}>
                Loading packages…
              </Text>
            </View>
          ) : listings.length === 0 ? (
            <View style={[styles.catalogueState, { borderColor: colors.border, backgroundColor: colors.card }]}>
              <Feather name="alert-circle" size={15} color={colors.mutedForeground} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.catalogueStateText, { color: colors.foreground }]}>
                  {catalogue.unavailable
                    ? "We couldn't load the package list."
                    : `No packages available for ${providerLabel} right now.`}
                </Text>
                <TouchableOpacity onPress={catalogue.refetch} accessibilityRole="button">
                  <Text style={[styles.catalogueRetry, { color: colors.primary }]}>Try again</Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : null}
          {listings.map((p) => {
            /*
             * Unavailable packages are shown, disabled, with the reason. They used to be filtered out
             * of the list entirely, so a bouquet a customer bought last month simply vanished with
             * nothing to explain it — which is a support ticket rather than an answer.
             */
            const buyable = isPackagePurchasable(p);
            const active = buyable && planName === p.planName;
            // `?? 0` is unreachable for a rendered price: the branch below requires a non-null amount.
            // It exists only so the fee quote is a plain number for the rows that do show one.
            const charge = utilityCharge(p.amount ?? 0, utilityFee.fee);
            return (
            <TouchableOpacity
              key={p.planName}
              style={[
                styles.packageRow,
                {
                  borderColor: active ? colors.primary : colors.border,
                  borderWidth: active ? 2 : 1,
                  backgroundColor: active ? `${colors.primary}1A` : colors.card,
                  borderRadius: colors.radius,
                  shadowColor: colors.foreground,
                  opacity: buyable ? 1 : 0.55,
                },
              ]}
              onPress={() => {
                if (!buyable || p.amount === null) return;
                setPlanName(p.planName);
                setPlanAmount(p.amount);
              }}
              disabled={!buyable}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityState={{ selected: active, disabled: !buyable }}
              accessibilityHint={buyable ? undefined : packageUnavailableLabel(p.unavailableReason)}
              testID={`cable-package-${p.planName}`}
            >
              <View style={{ flex: 1, gap: 3 }}>
                <Text
                  style={[
                    styles.packageLabel,
                    {
                      color: active ? colors.primary : buyable ? colors.foreground : colors.mutedForeground,
                      fontFamily: active ? 'PlusJakartaSans_700Bold' : 'PlusJakartaSans_600SemiBold',
                    },
                  ]}
                  numberOfLines={1}
                >
                  {packageName(p as any)}
                </Text>
                {buyable && p.amount !== null ? (
                  <Text
                    style={[styles.packagePrice, { color: colors.mutedForeground }]}
                    testID={`cable-price-${p.planName}`}
                  >
                    ₦{(canQuoteTotal(utilityFee.fee) ? charge.total : p.amount).toLocaleString()}
                  </Text>
                ) : (
                  <Text
                    style={[styles.packagePrice, { color: colors.mutedForeground }]}
                    testID={`cable-unavailable-${p.planName}`}
                  >
                    {packageUnavailableLabel(p.unavailableReason)}
                  </Text>
                )}
              </View>

              {active && <Feather name="check-circle" size={18} color={colors.primary} />}
            </TouchableOpacity>
            );
          })}
        </View>

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
        {}
        {automate ? null : autoRenewBlock}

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
        <Button
          title={
            scheduleOnly
              ?
                planAmount > 0
                ?
                  `Schedule ₦${(payableTotal ?? planAmount).toLocaleString()} ${cadenceShort(autoRenewFrequency)}`
                : 'Select a package to schedule'
              : payableTotal !== null
                ? `Pay ₦${payableTotal.toLocaleString()}`
                : 'Pay'
          }
          onPress={handlePay}
          loading={loading}
          size="lg"
          disabled={verificationBlocks}
        />
        {verificationBlocks ? (
          <Text style={[styles.gateNote, { color: colors.mutedForeground }]} numberOfLines={2}>
            {verifyState === 'checking'
              ? 'Checking the name on this smartcard…'
              : "We could not find this smartcard. Check the digits — money sent to the wrong one cannot be recovered."}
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
        amount={planAmount}
        productName={planLabel ? `${providerLabel} · ${planLabel}` : providerLabel}
        brandId={provider ?? undefined}
        brandKind="cable"
        utilityFee={canQuoteTotal(utilityFee.fee) ? utilityFee.fee : undefined}
        utilityFeeUnavailable={utilityFee.unavailable}
        onRetryUtilityFee={utilityFee.refetch}
        rows={[
          { label: 'Package', value: planLabel || '—' },
          { label: 'Smartcard / IUC', value: smartcardNumber },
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
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  content: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 16, gap: 14, flexGrow: 1 },
  sectionLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  providerRow: { flexDirection: 'row', gap: 10 },
  providerBtn: {
    flex: 1,
    paddingVertical: 16,
    gap: 8,
    borderWidth: 1.5,
    alignItems: 'center',
    shadowOpacity: 0.05,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 1,
  },
  providerText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  packageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 15,
    borderWidth: 1,
    shadowOpacity: 0.05,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 1,
  },
  packageLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  catalogueState: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 14,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  catalogueStateText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, lineHeight: 18 },
  catalogueRetry: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 13, marginTop: 4 },
  packagePrice: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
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
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});

export default function CableScreenRoute() {
  return <CableScreen key={useScreenInstance('/cable')} />;
}
