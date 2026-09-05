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
import { api, newIdempotencyKey } from '@/lib/api';
import { describePinOutcome } from '@/lib/pinOutcome';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';
import { AutoRenewToggle } from '@/components/AutoRenewToggle';
import { buildAutoRenewPayload, type AutoRenewFrequency } from '@/lib/autoRenew';
import { PhoneBillerBar } from '@/components/PhoneBillerBar';
import { detectNetwork, networkLabel, normaliseNetworkName } from '@workspace/nigeria';
import { ProviderMark } from '@/components/ProviderMark';
import { NETWORK_BRANDS } from '@/lib/providerBrands';
import { isTransportFailure } from '@/lib/errors';
import { UnconfirmedDebit } from '@/components/UnconfirmedDebit';
import { PurchaseResult } from '@/components/PurchaseResult';
import {
  describePurchaseOutcome,
  shouldCelebrate,
  type PurchaseOutcome,
  type PurchaseResponse,
} from '@/lib/purchaseOutcome';
import { useAuth } from '@/context/AuthContext';
import { recentRecipients, formatNgPhone } from '@/lib/recentRecipients';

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

export default function DataPlansScreen() {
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
  const [bucketId, setBucketId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [outcome, setOutcome] = useState<PurchaseOutcome | null>(null);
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
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);
  /** The order-review sheet, shown between the form and the PIN. */
  const [reviewOpen, setReviewOpen] = useState(false);
  /*
   * Standing permission to buy this again on a schedule. Off by default and never remembered
   * between visits — a recurring debit must be chosen deliberately each time it is set up.
   */
  const [autoRenew, setAutoRenew] = useState(false);
  const [autoRenewFrequency, setAutoRenewFrequency] = useState<AutoRenewFrequency>('monthly');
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
  const phoneReady = digits.length >= 11;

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

  /** Default to the first group with plans, and follow the catalogue when it changes. */
  useEffect(() => {
    if (!buckets.length) {
      if (bucketId !== null) setBucketId(null);
      return;
    }
    if (!bucketId || !buckets.some((b) => b.id === bucketId)) {
      setBucketId(buckets[0]!.id);
    }
  }, [buckets, bucketId]);

  const visiblePlans = useMemo(
    () => plans.filter((p) => p.bucket === bucketId),
    [plans, bucketId],
  );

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
    if (!phoneNumber || digits.length < 11) { setError('Enter a valid phone number'); return; }
    if (!network) { setError('Choose the network for this number'); return; }
    if (!planId) { setError('Select a data plan'); return; }
    setError('');
    setPinError('');
    setAttemptsLeft(null);
    setReviewOpen(true);
  };

  /**
   * Authorise and buy in one request — `/api/data/topup` is behind
   * `requirePinForDebit`, so without a PIN it always refused. See lib/pinOutcome.ts.
   */

  /**
   * Create the recurring subscription behind the auto-renew toggle.
   *
   * Never throws: the purchase it follows has already succeeded, and a failure to set up the
   * repeat must not be reported as a failure to buy. The customer can always set one up from
   * Subscriptions, so a silent miss costs little and a false error costs trust in the purchase.
   */
  const createAutoRenew = async () => {
    const payload = buildAutoRenewPayload({
      billerKind: 'data',
      name: `${network ? networkLabel(network as any) : 'Data'} ${chosenPlan?.size ?? ''} data`.trim(),
      amount: chosenPlan ? chosenPlan.price : 0,
      frequency: autoRenewFrequency,
      params: { network: network ?? '', phoneNumber, planId: chosenPlan?.planId ?? '' },
    });
    if (!payload) return;
    try {
      await api.post('/api/subscriptions', payload, { idempotencyKey: newIdempotencyKey() });
      void queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
    } catch {
      // Deliberately silent — see the docblock.
    }
  };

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
        ...(pin ? { pin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      });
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
      if (autoRenew && shouldCelebrate(purchaseOutcome)) {
        await createAutoRenew();
      }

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
      if (isTransportFailure(err)) {
        setStep('form');
        setUnconfirmed(true);
        return;
      }
      const outcome = describePinOutcome(err);
      if (outcome.keepPinOpen) {
        setPinError(outcome.message);
        setAttemptsLeft(outcome.attemptsLeft);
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
    return <PurchaseResult outcome={outcome} />;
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

      <ScrollView
        contentContainerStyle={[styles.content, chosenPlan ? { paddingBottom: 130 } : null]}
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
            <Text style={[styles.sectionLabel, { color: colors.foreground }]}>How long do you need?</Text>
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
          {phoneReady && !catalogueQ.isLoading && catalogueQ.data?.available && (
            <View style={{ gap: 14 }}>
              <View style={styles.durationRow}>
                {buckets.map((b) => {
                  const active = b.id === bucketId;
                  return (
                    <TouchableOpacity
                      key={b.id}
                      onPress={() => { setBucketId(b.id); setPlanId(''); }}
                      activeOpacity={0.8}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      style={[
                        styles.durationChip,
                        {
                          borderColor: active ? colors.primary : colors.border,
                          backgroundColor: active ? `${colors.primary}14` : colors.card,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.durationChipText,
                          { color: active ? colors.primary : colors.foreground },
                        ]}
                      >
                        {b.label}
                      </Text>
                      <Text style={[styles.durationChipCount, { color: colors.mutedForeground }]}>
                        {b.count}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              {/*
                Two columns, not one full-width row per plan.

                Rows meant one bundle per screen-width. MTN's monthly bucket has thirty of
                them, so the list ran for several screens and pushed everything after it —
                including the button that pays — far below the fold. A tile shows the two
                figures a bundle is actually chosen on (how much data, how much money) and
                fits twice as many per screenful, which is also the comparison the customer
                is making: this size against that price, side by side.
              */}
              <View style={styles.planGrid}>
                {visiblePlans.map((p) => {
                  const selected = planId === p.planId;
                  /*
                    The admin-set discount for THIS plan, as the SERVER priced it — this now
                    reflects `data_commission_percent` (the percentage the owner sets in admin)
                    as well as any flat per-plan rule, because GET /api/data/plans applies both.
                    `payable` is what the wallet is charged; `price` is the struck-through face
                    value. Older servers omit these, so fall back to the face value.
                  */
                  const payable = p.payable ?? p.price;
                  const saved = p.discount ?? Math.max(0, p.price - payable);
                  // "Save …" wording, matching lib/discountLogic.ts and the checkout sheet, so a
                  // customer sees the same phrase for the same number across screens.
                  const badge =
                    saved > 0
                      ? p.discountPercent
                        ? `Save ${p.discountPercent}%`
                        : `Save ₦${saved.toLocaleString()}`
                      : null;
                  return (
                    <TouchableOpacity
                      key={p.planId}
                      style={[
                        styles.planTile,
                        {
                          borderColor: selected ? colors.primary : colors.border,
                          backgroundColor: selected ? `${colors.primary}12` : colors.card,
                          borderRadius: colors.radius,
                        },
                      ]}
                      onPress={() => {
                        setPlanId(p.planId);
                        setError('');
                        void Haptics.selectionAsync();
                      }}
                      activeOpacity={0.85}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      testID={`data-plan-${p.planId}`}
                    >
                      <View style={styles.planTileTop}>
                        <Text
                          style={[styles.planLabel, { color: selected ? colors.primary : colors.foreground }]}
                          numberOfLines={1}
                        >
                          {p.headline}
                        </Text>
                        {selected ? <Feather name="check-circle" size={16} color={colors.primary} /> : null}
                      </View>

                      <Text style={[styles.planValidity, { color: colors.mutedForeground }]} numberOfLines={1}>
                        {p.validity}
                      </Text>

                      {/*
                        The provider's extra wording, one line inside a tile. Kept because
                        for some bundles it is the whole product ("+ 1GB YouTube Night");
                        clipped because for others it is a list of nine apps.
                      */}
                      {p.detail ? (
                        <Text style={[styles.planDesc, { color: colors.mutedForeground }]} numberOfLines={1}>
                          {p.detail}
                        </Text>
                      ) : null}

                      <View style={styles.planTileFoot}>
                        <View style={{ flexShrink: 1 }}>
                          {/* The face value, struck through, when a discount applies. */}
                          {saved > 0 ? (
                            <Text
                              style={[styles.planFaceValue, { color: colors.mutedForeground }]}
                              numberOfLines={1}
                            >
                              ₦{p.price.toLocaleString()}
                            </Text>
                          ) : null}
                          <Text
                            style={[styles.planAmount, { color: selected ? colors.primary : colors.foreground }]}
                            numberOfLines={1}
                          >
                            ₦{payable.toLocaleString()}
                          </Text>
                        </View>
                        {/*
                          Solid fill, not a 10%-alpha tint. At that opacity the saving was
                          the faintest thing on the tile, which is backwards: it is the one
                          detail that earns a second look, and the only one a customer
                          cannot work out for themselves from the size and the price.
                        */}
                        {badge ? (
                          <View style={[styles.planBadge, { backgroundColor: colors.success }]}>
                            <Text style={[styles.planBadgeText, { color: colors.successForeground }]}>
                              {badge}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>
          )}
        </View>

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
      </ScrollView>

      {/*
        A sticky action bar, pinned to the bottom of the screen — NOT the last child of
        the scroll list.

        This is the fix for the reported "selecting a plan does nothing" bug. The button
        was the final row inside the ScrollView, so with a full bucket of plans above it
        (MTN's monthly bucket alone is ~30 tiles) it sat a screen or two below the fold:
        tapping a tile highlighted it and revealed a CTA the customer never saw. Lifting
        it out of the scroll area means the price appears the instant a plan is chosen,
        in the same place every time, over the top of the list.

        It only mounts once a plan is chosen, so an empty screen carries no dead button —
        the earlier version was always visible but disabled, which reads as "broken"
        rather than "not yet".
      */}
      {chosenPlan ? (
        <View
          style={[
            styles.ctaBar,
            {
              backgroundColor: colors.background,
              borderTopColor: colors.border,
              paddingBottom: insets.bottom + 14,
            },
          ]}
        >
          <AutoRenewToggle
            enabled={autoRenew}
            onToggle={setAutoRenew}
            frequency={autoRenewFrequency}
            onFrequencyChange={setAutoRenewFrequency}
            amount={chosenPlan ? (chosenPlan.payable ?? chosenPlan.price) : 0}
            summary={chosenPlan && phoneNumber ? `${chosenPlan.size} to ${formatNgPhone(phoneNumber) || phoneNumber}` : null}
            unavailableReason={!network || !chosenPlan || phoneNumber.replace(/\D/g, '').length !== 11 ? 'incomplete' : null}
          />

          <Button
            title={`Pay ₦${(chosenPlan.payable ?? chosenPlan.price).toLocaleString()} · ${chosenPlan.size}`}
            onPress={handleBuy}
            loading={loading}
            size="lg"
          />
          <Text style={[styles.ctaCaption, { color: colors.mutedForeground }]}>
            {chosenPlan.validity} · {formatNgPhone(phoneNumber) || phoneNumber}
          </Text>
        </View>
      ) : null}
      <CheckoutSheet
        visible={reviewOpen}
        onClose={() => { setReviewOpen(false); setPinError(''); }}
        onAuthorize={(pin) => void submitPurchase(pin)}
        biometricScope="transfer"
        onBiometricAuthorized={(nonce) => void submitPurchase(undefined, nonce)}
        processing={loading}
        error={pinError}
        /*
         * The already-discounted price, so the sheet's headline and the charge match. The
         * server (GET /api/data/plans) has applied both the percentage and any flat rule, so
         * `discountKind` is deliberately NOT passed here — letting the sheet re-derive from the
         * flat rules alone would miss the percentage and, worse, could double-count a flat one.
         * The saving is already shown on the plan tile.
         */
        amount={chosenPlan ? (chosenPlan.payable ?? chosenPlan.price) : 0}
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
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 20 },
  sectionLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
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
  durationChipText: { fontFamily: 'Outfit_600SemiBold', fontSize: 13 },
  durationChipCount: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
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
  planLabel: { fontFamily: 'Outfit_700Bold', fontSize: 17, flexShrink: 1 },
  planDesc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 15 },
  planValidity: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5 },
  planAmount: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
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
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});
