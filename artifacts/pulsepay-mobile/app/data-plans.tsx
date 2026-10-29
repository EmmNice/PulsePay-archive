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

/*
 * `id` is the BACKEND ENUM VALUE and must stay exactly as the server validates
 * it. `label` is what the customer reads.
 *
 * 9mobile rebranded to T2, so the label is "T2" while the id stays "9mobile" —
 * changing the id would fail server-side validation and break every data
 * purchase on that network. The two are deliberately allowed to differ for
 * exactly this reason.
 */
/**
 * The networks, from the shared catalogue.
 *
 * Declared here as a local alias so the rest of this screen is untouched, but the DATA now
 * comes from `lib/providerBrands.ts`. This array used to be a hand-written copy, and
 * `data-plans.tsx` had a second copy that had already drifted: it labelled 9mobile **"T2"**,
 * which is not a brand anybody in Nigeria recognises and is what a customer saw when choosing
 * where to send their money.
 */
const NETWORKS = NETWORK_BRANDS;

/**
 * The catalogue comes from the provider, per phone number — mirrors web's
 * DataTopup.tsx exactly (same interfaces, same endpoint, same cadence
 * grouping).
 *
 * This screen previously carried its own hardcoded DATA_PLANS list (six
 * generic bundles — 100MB/1d ₦100 up to 10GB/30d ₦3500 — shown IDENTICALLY
 * for every network, including 9mobile). Those ids ("daily-100mb", etc.) were
 * invented client-side and meant nothing to 9PSB, so a purchase against them
 * could never have priced or fulfilled correctly. Web already replaced its
 * own equivalent hardcoded list with a live per-number catalogue (see the
 * comment on the identical types in DataTopup.tsx) — this brings mobile to
 * the same place, using the same `/api/data/plans?phone=` endpoint, so
 * 9mobile (and every other network) shows its own real, live-priced plans
 * instead of a generic list that happened to also appear under 9mobile's tab.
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
   * What the wallet is actually DEBITED, after the admin discount (`data_commission_percent`
   * and/or the flat per-plan rule). Added by GET /api/data/plans so the screen shows the same
   * number the server charges. Absent on older servers — fall back to `price`.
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
   * No default network.
   *
   * It used to be `'MTN'`, and that default was the bug: the chip said MTN while the
   * plan list header said "GLO · live prices" for the same number, because the plans
   * came from the provider's lookup on the typed line and the chip came from nowhere.
   * The chip is what gets posted and forwarded to the telecoms partner, so it is not a
   * cosmetic mismatch — it buys on the wrong network's product key.
   *
   * `null` until we know: detected from the number as it is typed, then corrected by
   * the provider's own answer, which is the only source that knows about ported lines.
   */
  const [network, setNetwork] = useState<string | null>(null);
  /*
   * The network picker is hidden by default.
   *
   * It used to be the FIRST thing on the screen, above the phone number — five buttons asking a
   * question the app answers itself a moment later from the number, and then answers again
   * authoritatively from the provider. So a customer's manual choice was silently replaced, and
   * the most prominent control on the screen was the one that mattered least.
   *
   * Now the number comes first and the network is shown as what it is: a detected value, with a
   * way to correct it if detection has not landed yet.
   */
  const [showNetworkPicker, setShowNetworkPicker] = useState(false);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [planId, setPlanId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [outcome, setOutcome] = useState<PurchaseOutcome | null>(null);
  /*
   * The ledger row the purchase produced, kept for the receipt.
   *
   * The response has always carried it — every bill route answers with the freshly re-read
   * transaction — and the screen was discarding everything but the delivery status. Held in state
   * rather than rebuilt from the form, so the receipt shows what the server recorded rather than
   * what we asked for.
   */
  const [receiptTx, setReceiptTx] = useState<PurchaseResponse | null>(null);
  /*
   * The PIN step. This screen had none, so every purchase was refused: the route
   * sits behind `requirePinForDebit` and the server's "Your transaction PIN is
   * required." was rendered as if it were a form validation error. See
   * lib/pinOutcome.ts for the full account.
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
   * Standing permission to buy this again on a schedule. Off by default and never remembered
   * between visits — a recurring debit must be chosen deliberately each time it is set up.
   */
  /*
   * The balance, shown as the funding source on the review sheet. Same ['wallet'] key
   * the dashboard uses, so it is served from cache on a warm app.
   */
  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<{ balance: string }>('/api/wallet'),
    retry: false,
    staleTime: 30_000,
  });

  // Only ask once the number is plausibly complete — see web's identical
  // `phoneReady` gate. Querying on every keystroke would hammer the provider
  // and show a catalogue for the wrong number halfway through typing.
  const digits = phoneNumber.replace(/\D/g, '');
  /*
   * VALID, not merely eleven digits long.
   *
   * This was `digits.length >= 11`, and counting digits is not the same as knowing a number is
   * real. `90415728272` is eleven digits and is not a Nigerian mobile number — it has no leading
   * `0` and no `234`, so its national part is eleven digits where every Nigerian MSISDN has ten.
   *
   * What the customer saw was worse than a rejection. `localPrefix` has nothing to strip from
   * that string, so it takes the first three digits, prepends a zero, and confidently reports
   * `0904` → **Airtel**; the screen then queried the provider, which of course could not resolve
   * the number, and rendered *"We could not load data bundles just now. Please try again
   * shortly."* So a typo was presented as a provider outage, with an invitation to retry
   * something that can never succeed.
   *
   * `isCompleteNigerianMsisdn` already encoded the correct rule and was exported and unused —
   * every gate in the app counted digits instead. Using it is the whole fix.
   */
  const phoneValid = isCompleteNigerianMsisdn(phoneNumber);
  const phoneReady = phoneValid;
  /*
   * Long enough to have finished typing, but not a real number. Distinguished from "still
   * typing" so the message names the actual problem instead of staying silent.
   */
  const phoneLooksWrong = digits.length >= 11 && !phoneValid;

  /*
   * Numbers this customer has bought data or airtime for before.
   *
   * Typing eleven digits is the slowest part of this screen and a mistyped digit sends the
   * bundle to a stranger's phone, unrecoverably. There is no beneficiary table for airtime and
   * data, so these come from the notes the purchase routes already write — see
   * lib/recentRecipients.ts for why parsing them beats a migration that could backfill nothing.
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
   * The provider's answer wins.
   *
   * `getPhoneNetwork` on the server asks the telco, so it is right about a ported
   * number and a prefix table never can be. When it disagrees with what we guessed
   * while the customer was typing, the chip moves — silently, because the customer did
   * not choose the guess and does not need to be told it was replaced.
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
     * The same validity check as the catalogue gate, not a length check. `digits.length < 11`
     * passed `90415728272` — eleven digits, no leading zero, not a Nigerian number.
     */
    if (!isCompleteNigerianMsisdn(phoneNumber)) {
      setError('That is not a Nigerian mobile number. It should be 11 digits starting with 0.');
      return;
    }
    if (!network) { setError('Choose the network for this number'); return; }
    if (!planId) { setError('Select a data plan'); return; }
    setError('');
    // Clearing the PIN error also clears the attempt count, which is now part of that sentence.
    setPinError('');
    setReviewOpen(true);
  };

  /**
   * Authorise and buy in one request — `/api/data/topup` is behind
   * `requirePinForDebit`, so without a PIN it always refused. See lib/pinOutcome.ts.
   */

  const submitPurchase = async (pin?: string, biometricAuthorization?: string) => {
    setPinError('');
    setLoading(true);
    try {
      // No `amount`: the server prices this from the provider's own catalogue
      // for this number — the exact fix web's comment documents, now applied
      // here too. Sending a client-computed amount was the pricing hole.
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
       * The provider's verdict decides the claim. This was an unconditional
       * `setSuccess(true)`, so "accepted, outcome unknown" rendered a green "Data
       * Activated!" — and a vend the reconciler later refunded had already been
       * reported as a success.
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
      /*
       * Set up the repeat, now that this purchase has actually gone through. Creating it
       * first would leave a monthly commitment for a payment that never happened.
       */
      setReceiptTx(result as PurchaseResponse);
      setOutcome(purchaseOutcome);
    } catch (err: unknown) {
      /*
       * Checked FIRST, because a lost response is not a PIN problem and must not be described
       * as one. `describePinOutcome` would fall through to its default branch and tell the
       * customer "if you were debited, the amount is returned automatically" — the sentence
       * that was flatly false for the airtime purchase which had actually COMPLETED.
       *
       * Three outcomes, not two: succeeded, failed, unknown. See components/UnconfirmedDebit.
       */
      if (isIndeterminateOutcome(err)) {
        setStep('form');
        setUnconfirmed(true);
        return;
      }
      /*
       * A refunded bill (409 { refunded: true }) — show it on the clean result screen, not as a
       * form error behind the PIN keypad. After the indeterminate check, before the PIN one.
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
        // The attempt count is part of the sentence; see pinErrorText. The account locks after four.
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
   * No full-screen PIN step. Authorising happens inside the checkout sheet
   * (components/CheckoutSheet.tsx): "Confirm & Pay" switches it into PIN mode, Face ID
   * is offered there, and the fourth digit fires the payment — so the customer never
   * leaves the summary they just confirmed.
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
        `style={styles.flex}`, and no reserved clearance — see app/send-external.tsx.

        The `chosenPlan ? { paddingBottom: 130 }` was clearance for the pay bar that appears
        once a plan is chosen. That bar is pinned AFTER this container and carries its own
        `insets.bottom`, so it never overlaid the content; the padding only added dead air at
        the moment the screen had the most to show. Explicit flex here makes that provable.
      */}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {/*
          ── Who is this for? ───────────────────────────────────────────────
          The number first, because it is the only thing the customer actually knows and
          everything else on the screen follows from it: the network is detected from it and
          the plans are priced for it.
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
            {/*
              The network as the PROVIDER reports it, labelled as confirmation rather
              than as a second opinion. Previously this read "GLO · live prices" beside a
              chip that said MTN, with nothing reconciling the two.
            */}
            {providerNetwork && (
              <Text style={[styles.plansHint, { color: colors.mutedForeground }]}>
                {networkLabel(providerNetwork as any)} · live prices
              </Text>
            )}
          </View>

          {/*
            No "enter a number to see plans" placeholder. It occupied the space the plans
            themselves fill a moment later, so the screen showed a box explaining that it
            was empty. With nothing there the section simply has no rows until the
            catalogue arrives, which is what every plan list in this market does.
          */}
          {phoneReady && catalogueQ.isLoading && (
            <View style={styles.loadingRow}>
              <ActivityIndicator color={colors.primary} />
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>Loading plans…</Text>
            </View>
          )}

          {/*
            Honest unavailability — matches web. When the provider catalogue
            cannot be reached, this says so instead of falling back to a stale
            hardcoded list. Showing prices we cannot honour is how a customer
            gets debited for a bundle that never arrives.
          */}
          {/*
            The number itself is wrong — say so, and do not blame the provider.

            This branch is why the gate above had to become a validity check rather than a length
            check. Without it, an eleven-digit non-number fell through to the "Data plans
            unavailable / try again shortly" panel below, which is a sentence about OUR provider
            being unreachable. The customer retries, gets the same thing, and concludes the app is
            broken — when the only problem is a missing leading zero that nothing pointed at.
          */}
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
            Duration first, then the plans for it.
            
            Every plan for every duration used to be rendered at once, in three-across
            tiles titled with the provider's raw bundle field — so a Glo tile read
            "135MB (WhatsApp, Twitter, Facebook,TikTok, snapchat, …)" over eight lines
            and the page went on for screens. A customer knows how long they want
            before they know how many gigabytes, which is how every bank does it.
            
            The groups come from the server (`catalogue.buckets`), already ordered and
            with empty ones removed, so the phone and the browser cannot disagree about
            what "Weekly" means.
          */}
          {/*
            ── The bundle picker ──────────────────────────────────────────────
            A dropdown that opens a sheet, not a grid of every bundle.

            The grid was the reported "nowhere to pay": MTN's monthly bucket is ~30 tiles,
            so the list ran for screenfuls and pushed the pay button below the fold, and
            whether the CTA was visible depended on how long the catalogue happened to be.
            The form is now a fixed height — number, bundle, pay — and the list lives in
            `components/DataBundleSheet.tsx`, where the duration chips became a filter over
            one list (which is also what made "All" possible).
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
        ── The pay bar, ALWAYS mounted ────────────────────────────────────────
        Pinned outside the scroll list, and no longer conditional.

        It used to mount only once a plan was chosen. Combined with a grid tall enough to
        push everything below the fold, that is the owner's report: "look at data, nowhere
        to pay" — the button genuinely was not on the screen. A commit control whose
        EXISTENCE depends on form state cannot be found by someone who has not yet
        satisfied that state, which is exactly when they are looking for it.

        So it is always here and simply disabled until there is something to pay for, with
        the reason on the button itself. That is also what the bank app the owner pointed at
        does. `insets.bottom` keeps it clear of the Android navigation bar.
      */}
      <View
        style={[
          styles.ctaBar,
          {
            backgroundColor: colors.background,
            borderTopColor: colors.border,
            /*
             * `Math.max(insets.bottom, 12)` rather than `insets.bottom` alone, matching
             * send-external, cable and electricity. An older phone with hardware keys reports a
             * zero bottom inset, and this was the one pinned pay bar left without a floor for
             * that — 14px on such a device puts the only commit control flush against the
             * screen edge.
             */
            paddingBottom: Math.max(insets.bottom, 12) + 14,
          },
        ]}
      >
          {/*
            ── NO AUTO-RENEW TOGGLE HERE, DELIBERATELY ─────────────────────────
            Data cannot be scheduled. `POST /api/subscriptions` refuses it with
            KIND_NOT_SCHEDULABLE (see SUBSCRIPTION_CREATABLE_KINDS): a plan id is a perishable
            reference the provider can withdraw from sale between renewals, so a schedule built
            on one is a standing instruction to buy something that may no longer exist.

            A toggle WAS offered here. It posted `billerKind: 'data'`, took the 400, and
            discarded it in an empty catch — so the customer paid for the bundle, was told
            nothing, and no subscription was created. `AutoRenewKind` in lib/autoRenew.ts now
            makes re-adding it a compile error.
          */}

          {/*
            The button states the charge when there is one, and why it is unavailable when
            there is not — never a bare "Buy Data" that gives no reason for being inert.
          */}
          <Button
            title={
              chosenPlan
                ? /*
                   * The amount and nothing else.
                   *
                   * This was `Pay ₦50 · ${chosenPlan.size}`, and `size` is whatever the provider
                   * calls the bundle. For the social packs that is a list — "WhatsApp, Twitter,
                   * Facebook" — so the commit button became a paragraph, truncated by the button
                   * at whatever width the device happened to be, which is the one control that
                   * must be unambiguous at a glance.
                   *
                   * The bundle has not stopped being shown: it is named on the plan tile the
                   * customer just tapped, repeated in the caption directly below this, and listed
                   * again on the review sheet before any PIN is asked for. Three places, none of
                   * them load-bearing for the decision to press.
                   */
                  `Pay ₦${(chosenPlan.payable ?? chosenPlan.price).toLocaleString()}`
                : /*
                   * "Check the phone number" rather than "Enter phone number" once something has
                   * been typed. Telling a customer who has just typed eleven digits to enter a
                   * phone number reads as the app not having noticed, so the one state that used
                   * to be silently wrong now names itself.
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
             * The bundle name moved here from the button. `numberOfLines={2}` because the social
             * packs name every app they cover and this bar is pinned above the navigation inset —
             * an unbounded wrap would push the button it is meant to describe off the screen.
             */
            <Text
              style={[styles.ctaCaption, { color: colors.mutedForeground }]}
              numberOfLines={2}
            >
              {chosenPlan.size} · {chosenPlan.validity} · {formatNgPhone(phoneNumber) || phoneNumber}
            </Text>
          ) : null}
        </View>

        {/*
          The bundle list. Mounted here, outside the ScrollView, so it overlays the whole
          screen rather than being clipped by the scroll container.
        */}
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
         * The full plan price: data now earns cashback after delivery instead of a discount. The
         * sheet asks the server for the reward (GET /api/cashback/quote), so it matches the charge.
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
  /* The closed bundle dropdown — one fixed-height row, whatever the catalogue size. */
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
   * A two-column grid of plan tiles.
   *
   * `flexBasis: '48%'` with `flexWrap` and a gap gives two-per-row that reflow to one on a
   * very narrow screen, without measuring the viewport. The tile carries only the size,
   * validity, one line of provider wording and the price — the four things a bundle is
   * chosen on — so it stays short instead of the eight-line cards the raw provider
   * description used to produce.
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
   * The pinned pay bar. A hairline top border and the screen's own background so it reads
   * as a shelf over the list rather than a floating card — the "broken white floating
   * container" in the report was a bare padded View with no seam to the content under it.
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
export default function DataPlansScreenRoute() {
  return <DataPlansScreen key={useScreenInstance('/data-plans')} />;
}
