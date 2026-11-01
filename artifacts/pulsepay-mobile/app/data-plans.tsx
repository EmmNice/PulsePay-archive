import React, { useEffect, useMemo, useState } from 'react';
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
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { api, newIdempotencyKey, BILL_REQUEST_TIMEOUT_MS } from '@/lib/api';
import { describePinOutcome } from '@/lib/pinOutcome';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';
import { PhoneBillerBar } from '@/components/PhoneBillerBar';
import { DataBundleSheet, describePlan, planPricing } from '@/components/DataBundleSheet';
import {
  detectNetwork,
  isCompleteNigerianMsisdn,
  networkLabel,
  normaliseNetworkName,
} from '@workspace/nigeria';
import { ProviderMark } from '@/components/ProviderMark';
import { NETWORK_BRANDS } from '@/lib/providerBrands';
import { isIndeterminateOutcome, pinErrorText } from '@/lib/errors';
import { UnconfirmedDebit } from '@/components/UnconfirmedDebit';
import { PurchaseResult } from '@/components/PurchaseResult';
import {
  describePurchaseOutcome,
  describeRefundedError,
  shouldCelebrate,
  type PurchaseOutcome,
  type PurchaseResponse,
} from '@/lib/purchaseOutcome';
import { useAuth } from '@/context/AuthContext';
import { recentRecipients, formatNgPhone } from '@/lib/recentRecipients';
import { useScreenInstance } from '@/hooks/useScreenInstance';

/** The networks, from the shared catalogue in `lib/providerBrands.ts`. */
const NETWORKS = NETWORK_BRANDS;

/**
 * A live plan from the provider's per-number catalogue (`/api/data/plans?phone=`).
 * Mirrors the types in web's DataTopup.tsx.
 */
interface LivePlan {
  planId: string;
  size: string;
  /** The size on its own — "135MB" — for the tile title. */
  headline: string;
  /** Whatever the provider said beyond the size, shown small. */
  detail: string | null;
  validity: string;
  days: number | null;
  /** The provider's FACE VALUE. Kept as-is; the server prices the debit from this. */
  price: number;
  /**
   * What the wallet is debited after the admin discount (`data_commission_percent` and/or the
   * flat per-plan rule). Absent on older servers, so fall back to `price`.
   */
  payable?: number;
  /** The saving in naira (`price - payable`), for the "Save ₦X" pill. */
  discount?: number;
  /** The percentage, when the discount came from `data_commission_percent`. */
  discountPercent?: number | null;
  /** Cashback earned once delivered (the full price is paid), and its rate when a percentage. */
  cashback?: number;
  cashbackPercent?: number | null;
  cadence: 'daily' | 'weekly' | 'monthly' | 'extended';
  bucket: string;
  label: string;
}

interface PlanBucket {
  id: string;
  label: string;
  hint: string;
  count: number;
}

interface PlanCatalogue {
  available: boolean;
  reason?: string;
  network: string | null;
  plans: LivePlan[];
  /** Duration groups, in display order, empty ones already removed by the server. */
  buckets?: PlanBucket[];
}

function DataPlansScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  /*
   * No default network. The posted network selects the provider's product key, so it is
   * `null` until detected from the typed number, then corrected by the provider's lookup,
   * which knows about ported lines.
   */
  const [network, setNetwork] = useState<string | null>(null);
  /*
   * The network picker is hidden by default, since the network is detected from the number.
   */
  const [showNetworkPicker, setShowNetworkPicker] = useState(false);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [planId, setPlanId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [outcome, setOutcome] = useState<PurchaseOutcome | null>(null);
  /*
   * The ledger row the purchase produced, kept for the receipt so it shows what the server
   * recorded rather than what the form asked for.
   */
  const [receiptTx, setReceiptTx] = useState<PurchaseResponse | null>(null);
  /*
   * The PIN step. The route sits behind `requirePinForDebit`. See lib/pinOutcome.ts.
   */
  const [step, setStep] = useState<'form' | 'pin'>('form');
  const [pinError, setPinError] = useState('');
  /** Set when the debit was sent and no answer came back. See components/UnconfirmedDebit. */
  const [unconfirmed, setUnconfirmed] = useState(false);
  /** The order-review sheet, shown between the form and the PIN. */
  const [reviewOpen, setReviewOpen] = useState(false);
  const [useCashback, setUseCashback] = useState(false);
  /** The bundle picker. See components/DataBundleSheet.tsx. */
  const [sheetOpen, setSheetOpen] = useState(false);
  /*
   * The balance, shown as the funding source on the review sheet. Same ['wallet'] key
   * as the dashboard, so it is usually served from cache.
   */
  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<{ balance: string }>('/api/wallet'),
    retry: false,
    staleTime: 30_000,
  });

  // Only query once the number is complete, matching web's `phoneReady` gate, so the
  // provider is not called on every keystroke.
  const digits = phoneNumber.replace(/\D/g, '');
  /*
   * A valid MSISDN, not just eleven digits. `90415728272` has eleven digits but no leading
   * `0` or `234`, and a length check let it through to a provider lookup that failed as if
   * the provider were down.
   */
  const phoneValid = isCompleteNigerianMsisdn(phoneNumber);
  const phoneReady = phoneValid;
  /*
   * Long enough to have finished typing but not a valid number, so the screen can say so.
   */
  const phoneLooksWrong = digits.length >= 11 && !phoneValid;

  /*
   * Numbers this customer has bought data or airtime for before, parsed from transaction
   * notes because there is no beneficiary table for these. See lib/recentRecipients.ts.
   */
  const recentQ = useQuery({
    queryKey: ['transactions'],
    queryFn: () => api.get<{ note?: string | null; createdAt?: string | null }[]>('/api/transactions'),
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });
  const myPhone = (user?.phone ?? '').replace(/\D/g, '');
  const recents = useMemo(
    () => recentRecipients(recentQ.data, { exclude: myPhone }),
    [recentQ.data, myPhone],
  );

  const catalogueQ = useQuery({
    queryKey: ['data-plans', digits],
    queryFn: () => api.get<PlanCatalogue>(`/api/data/plans?phone=${digits}`),
    enabled: phoneReady,
    staleTime: 15 * 60 * 1000,
  });

  const plans = catalogueQ.data?.available ? catalogueQ.data.plans : [];
  const chosenPlan = plans.find((p) => p.planId === planId);
  const buckets = catalogueQ.data?.buckets ?? [];

  /*
   * The provider's network wins over the prefix guess. `getPhoneNetwork` asks the telco,
   * so it is right about ported numbers.
   */
  const providerNetwork = normaliseNetworkName(catalogueQ.data?.network);
  useEffect(() => {
    if (providerNetwork && providerNetwork !== network) {
      setNetwork(providerNetwork);
      setPlanId('');
    }
  }, [providerNetwork, network]);



  /** Detect from the prefix as the customer types, so the chip is right immediately. */
  const handlePhoneChange = (text: string) => {
    const cleaned = text.replace(/\D/g, '').slice(0, 11);
    setPhoneNumber(cleaned);
    setPlanId('');
    const detected = detectNetwork(cleaned);
    if (detected) setNetwork(detected);
  };

  /** Validate, then hand over to the PIN step. Nothing is sent from here. */
  const handleBuy = () => {
    /*
     * The same validity check as the catalogue gate, not a length check.
     */
    if (!isCompleteNigerianMsisdn(phoneNumber)) {
      setError('That is not a Nigerian mobile number. It should be 11 digits starting with 0.');
      return;
    }
    if (!network) { setError('Choose the network for this number'); return; }
    if (!planId) { setError('Select a data plan'); return; }
    setError('');
    // Clearing the PIN error also clears the attempt count shown in it.
    setPinError('');
    setReviewOpen(true);
  };

  /**
   * Authorise and buy in one request. `/api/data/topup` is behind `requirePinForDebit`.
   */

  const submitPurchase = async (pin?: string, biometricAuthorization?: string) => {
    setPinError('');
    setLoading(true);
    try {
      // No `amount`: the server prices this from the provider's catalogue for this number.
      const result = await api.post<PurchaseResponse>('/api/data/topup', {
        network,
        phoneNumber: phoneNumber.trim(),
        planId,
        ...(useCashback ? { useCashback: true } : {}),
        ...(pin ? { pin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      // A 9PSB data vend runs ~18s. The default read budget is too tight.
      }, { timeoutMs: BILL_REQUEST_TIMEOUT_MS });
      /*
       * The provider's verdict decides what is shown; "accepted, outcome unknown" is not a success.
       */
      const purchaseOutcome = describePurchaseOutcome(
        result,
        chosenPlan
          ? `${chosenPlan.size} · ${chosenPlan.validity} for ${phoneNumber.trim()}`
          : `Data for ${phoneNumber.trim()}`,
      );
      if (shouldCelebrate(purchaseOutcome)) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
      void queryClient.invalidateQueries({ queryKey: ['transactions'] });
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });
      setReceiptTx(result as PurchaseResponse);
      setOutcome(purchaseOutcome);
    } catch (err: unknown) {
      /*
       * Checked first: a lost response means the outcome is unknown, not a PIN failure, and
       * `describePinOutcome` would wrongly promise a refund. See components/UnconfirmedDebit.
       */
      if (isIndeterminateOutcome(err)) {
        setStep('form');
        setUnconfirmed(true);
        return;
      }
      /*
       * A refunded bill (409 { refunded: true }) goes to the result screen, not the form.
       * Checked after the indeterminate check and before the PIN one.
       */
      const refunded = describeRefundedError(
        err,
        chosenPlan
          ? `${chosenPlan.size} · ${chosenPlan.validity} for ${phoneNumber.trim()}`
          : `Data for ${phoneNumber.trim()}`,
      );
      if (refunded) {
        setReceiptTx(null);
        setOutcome(refunded);
        return;
      }
      const outcome = describePinOutcome(err);
      if (outcome.keepPinOpen) {
        // Includes the attempt count (see pinErrorText). The account locks after four.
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

  if (outcome) {
    return <PurchaseResult outcome={outcome} transaction={receiptTx} />;
  }

  if (unconfirmed) {
    return <UnconfirmedDebit what={`Data bundle for ${phoneNumber}`} />;
  }

  /*
   * PIN and Face ID authorisation happen inside the checkout sheet
   * (components/CheckoutSheet.tsx), not on a separate screen.
   */

  return (
    <KeyboardAvoidingView style={[styles.flex, { backgroundColor: colors.background }]} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Buy Data</Text>
        <View style={{ width: 32 }} />
      </View>

      {/*
        No bottom clearance needed: the pay bar is pinned after this container, not over it.
        See app/send-external.tsx.
      */}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {/*
          The number comes first: the network is detected from it and the plans are priced for it.
        */}
        <PhoneBillerBar
          label="Phone number"
          value={phoneNumber}
          onChangeText={handlePhoneChange}
          billerId={network ?? undefined}
          billerLabel={network ? networkLabel(network as any) : null}
          billerKind="network"
          billerOptions={NETWORK_BRANDS.map((n) => ({ id: n.id, label: n.label }))}
          onSelectBiller={(id) => setNetwork(normaliseNetworkName(id) ?? id)}
          recents={[
            ...(myPhone.length === 11 ? [myPhone] : []),
            ...recents.map((r) => r.phone),
          ]}
          onPickContact={(phone) => handlePhoneChange(phone)}
          detected={!!network && !providerNetwork}
        />

        <View style={{ gap: 8 }}>
          <View style={styles.plansHeader}>
            {/* Only once there is a number: a heading over nothing reads as a broken screen. */}
            {phoneReady && (
              <Text style={[styles.sectionLabel, { color: colors.foreground }]}>How long do you need?</Text>
            )}
            {/* The network as the provider reports it. */}
            {providerNetwork && (
              <Text style={[styles.plansHint, { color: colors.mutedForeground }]}>
                {networkLabel(providerNetwork as any)} · live prices
              </Text>
            )}
          </View>

          {/* No placeholder before a number is entered; the section stays empty until plans load. */}
          {phoneReady && catalogueQ.isLoading && (
            <View style={styles.loadingRow}>
              <ActivityIndicator color={colors.primary} />
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>Loading plans…</Text>
            </View>
          )}

          {/*
            When the catalogue cannot be loaded, say so rather than show a hardcoded list with
            prices we cannot honour. Matches web.
          */}
          {/* An invalid number gets its own message, so it is not reported as a provider outage. */}
          {phoneLooksWrong && (
            <View style={[styles.notice, { borderColor: colors.destructive, backgroundColor: `${colors.destructive}12` }]}>
              <Text style={[styles.noticeTitle, { color: colors.foreground }]}>Check this number</Text>
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
                That is not a Nigerian mobile number. It should be 11 digits starting with 0 — for
                example 0803, 0806 or 0904.
              </Text>
            </View>
          )}

          {phoneReady && !catalogueQ.isLoading && !catalogueQ.data?.available && (
            <View style={[styles.notice, { borderColor: colors.warning, backgroundColor: `${colors.warning}12` }]}>
              <Text style={[styles.noticeTitle, { color: colors.foreground }]}>Data plans unavailable</Text>
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
                {catalogueQ.data?.reason ?? 'We could not load data bundles just now. Please try again shortly.'}
              </Text>
            </View>
          )}

          {/*
            Duration groups come from the server (`catalogue.buckets`), already ordered and with
            empty ones removed, so phone and web agree on what "Weekly" means.
          */}
          {/*
            The bundle picker: a fixed-height dropdown that opens components/DataBundleSheet.tsx,
            so a long catalogue cannot push the pay button off screen.
          */}
          {phoneReady && !catalogueQ.isLoading && catalogueQ.data?.available && (
            <TouchableOpacity
              onPress={() => { setSheetOpen(true); void Haptics.selectionAsync(); }}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel="Select data bundle"
              testID="data-bundle-dropdown"
              style={[
                styles.dropdown,
                {
                  backgroundColor: colors.card,
                  borderColor: chosenPlan ? colors.primary : colors.border,
                },
              ]}
            >
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                {chosenPlan ? (
                  <>
                    <Text style={[styles.dropdownValue, { color: colors.foreground }]} numberOfLines={1}>
                      {describePlan(chosenPlan)}
                    </Text>
                    <Text style={[styles.dropdownHint, { color: colors.mutedForeground }]} numberOfLines={1}>
                      {`₦${(chosenPlan.payable ?? chosenPlan.price).toLocaleString()}`}
                      {planPricing(chosenPlan).badge ? ` · ${planPricing(chosenPlan).badge}` : ''}
                    </Text>
                  </>
                ) : (
                  <Text style={[styles.dropdownPlaceholder, { color: colors.mutedForeground }]}>
                    Select data bundle
                  </Text>
                )}
              </View>
              <Feather name="chevron-down" size={20} color={colors.mutedForeground} />
            </TouchableOpacity>
          )}
        </View>

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
      </ScrollView>

      {/*
        The pay bar is always mounted, pinned outside the scroll list, and disabled with a
        reason until there is something to pay for. `insets.bottom` keeps it clear of the
        Android navigation bar.
      */}
      <View
        style={[
          styles.ctaBar,
          {
            backgroundColor: colors.background,
            borderTopColor: colors.border,
            /*
             * A 12px floor, as in send-external, cable and electricity, because phones with
             * hardware keys report a zero bottom inset.
             */
            paddingBottom: Math.max(insets.bottom, 12) + 14,
          },
        ]}
      >
          {/*
            No auto-renew toggle: `POST /api/subscriptions` refuses data with KIND_NOT_SCHEDULABLE,
            because the provider can withdraw a plan id between renewals. `AutoRenewKind` in
            lib/autoRenew.ts makes adding one a compile error.
          */}

          {/* The button shows the charge, or why it is unavailable. */}
          <Button
            title={
              chosenPlan
                ? /*
                   * The amount only. Provider bundle names can be long lists of apps; the bundle
                   * is shown in the caption below and on the review sheet.
                   */
                  `Pay ₦${(chosenPlan.payable ?? chosenPlan.price).toLocaleString()}`
                : /*
                   * "Check the phone number" once eleven invalid digits have been typed.
                   */
                  phoneLooksWrong
                  ? 'Check the phone number'
                  : !phoneReady
                    ? 'Enter phone number'
                    : 'Select data bundle'
            }
            onPress={chosenPlan ? handleBuy : () => setSheetOpen(true)}
            loading={loading}
            size="lg"
            disabled={!phoneReady}
          />
          {chosenPlan ? (
            /*
             * Capped at two lines because social bundle names list every app and an unbounded
             * wrap would push the button off screen.
             */
            <Text
              style={[styles.ctaCaption, { color: colors.mutedForeground }]}
              numberOfLines={2}
            >
              {chosenPlan.size} · {chosenPlan.validity} · {formatNgPhone(phoneNumber) || phoneNumber}
            </Text>
          ) : null}
        </View>

        {/* Mounted outside the ScrollView so the sheet is not clipped by it. */}
        <DataBundleSheet
          visible={sheetOpen}
          onClose={() => setSheetOpen(false)}
          plans={plans}
          buckets={buckets}
          selectedPlanId={planId}
          onSelect={(id) => { setPlanId(id); setError(''); }}
        />
      <CheckoutSheet
        visible={reviewOpen}
        onClose={() => { setReviewOpen(false); setPinError(''); }}
        onAuthorize={(pin) => void submitPurchase(pin)}
        biometricScope="transfer"
        onBiometricAuthorized={(nonce) => void submitPurchase(undefined, nonce)}
        processing={loading}
        error={pinError}
        /*
         * The full plan price: data earns cashback after delivery rather than a discount. The
         * sheet gets the reward from GET /api/cashback/quote.
         */
        amount={chosenPlan ? chosenPlan.price : 0}
        discountKind="data"
        discountBiller={network ?? undefined}
        discountPlanId={chosenPlan?.planId ?? null}
        onUseCashbackChange={setUseCashback}
        productName={chosenPlan ? `${chosenPlan.size} · ${chosenPlan.validity}` : 'Data plan'}
        brandId={network ?? undefined}
        brandKind="network"
        rows={[
          { label: 'Recipient', value: formatNgPhone(phoneNumber) || phoneNumber },
          { label: 'Fee', value: 'Free', muted: true },
        ]}
        sourceBalance={walletQ.data ? parseFloat(String(walletQ.data.balance)) : undefined}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  content: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 16, gap: 14, flexGrow: 1 },
  sectionLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  networkRow: { flexDirection: 'row', gap: 10, flexWrap: 'wrap' },
  networkBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 10, borderWidth: 1.5 },
  networkDot: { width: 10, height: 10, borderRadius: 5 },
  networkLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  plansHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  plansHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  sectionRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  durationRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  durationChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 13,
    height: 36,
    borderWidth: 1.5,
    borderRadius: 999,
  },
  durationChipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  durationChipCount: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  /* The closed bundle dropdown, one fixed-height row whatever the catalogue size. */
  dropdown: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 58,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderWidth: 1.5,
    borderRadius: 14,
  },
  dropdownPlaceholder: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  dropdownValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15.5 },
  dropdownHint: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  /*
   * A two-column grid of plan tiles. The flex basis with wrap reflows to one column on a very
   * narrow screen without measuring the viewport.
   */
  planGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  planTile: {
    flexBasis: '47%',
    flexGrow: 1,
    gap: 4,
    padding: 14,
    borderWidth: 1.5,
    minHeight: 96,
  },
  planTileTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 },
  planTileFoot: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginTop: 'auto' },
  planLabel: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17, flexShrink: 1 },
  planDesc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 15 },
  planValidity: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5 },
  planAmount:{ fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  planFaceValue: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11,
    textDecorationLine: 'line-through',
  },
  planBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 },
  planBadgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10.5 },
  /*
   * The pinned pay bar, with a hairline top border and the screen background so it reads as
   * part of the screen rather than a floating card.
   */
  ctaBar: {
    paddingHorizontal: 20,
    paddingTop: 14,
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  notice: { padding: 14, borderWidth: StyleSheet.hairlineWidth, gap: 4, borderRadius: 14 },
  noticeTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  noticeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8 },
  quickRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  quickChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    height: 34,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
  },
  quickChipText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  detectedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
  },
  detectedLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  detectedHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: 1 },
  changeLink: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  ctaCaption: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, textAlign: 'center' },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  successContainer: { flex: 1, alignItems: 'center', gap: 12, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  successTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 26, letterSpacing: 0 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});

/*
 * Keyed on `useScreenInstance` so leaving the route discards all screen state and returning
 * mounts a fresh instance. A remount avoids maintaining a reset list by hand. See the hook for
 * why the trigger is route departure rather than blur.
 */
export default function DataPlansScreenRoute() {
  return <DataPlansScreen key={useScreenInstance('/data-plans')} />;
}
