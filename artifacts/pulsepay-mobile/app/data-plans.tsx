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
import { api } from '@/lib/api';
import { describePinOutcome } from '@/lib/pinOutcome';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';
import { useDiscountRules } from '@/hooks/useDiscountRules';
import { discountBadge, quoteDiscount } from '@/lib/discountLogic';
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
  price: number;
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
   * The admin-managed discount rules, for the per-plan badges. Display only — the
   * server prices the debit from the same rules. Shared cache with the checkout sheet.
   */
  const discountRules = useDiscountRules();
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

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {/*
          ── Who is this for? ───────────────────────────────────────────────
          The number first, because it is the only thing the customer actually knows and
          everything else on the screen follows from it: the network is detected from it and
          the plans are priced for it.
        */}
        <View style={{ gap: 10 }}>
          <FormInput
            label="Phone number"
            placeholder="08012345678"
            value={phoneNumber}
            onChangeText={handlePhoneChange}
            keyboardType="phone-pad"
            leftIcon={<Feather name="phone" size={16} color={colors.mutedForeground} />}
          />

          {/* One tap for the numbers a customer actually buys for. */}
          {(myPhone.length === 11 || recents.length > 0) && (
            <View style={styles.quickRow}>
              {myPhone.length === 11 && (
                <TouchableOpacity
                  style={[styles.quickChip, { borderColor: colors.border, backgroundColor: colors.card }]}
                  onPress={() => handlePhoneChange(myPhone)}
                  accessibilityRole="button"
                  testID="data-my-number"
                >
                  <Feather name="user" size={13} color={colors.primary} />
                  <Text style={[styles.quickChipText, { color: colors.foreground }]}>My number</Text>
                </TouchableOpacity>
              )}
              {recents.map((r) => (
                <TouchableOpacity
                  key={r.phone}
                  style={[styles.quickChip, { borderColor: colors.border, backgroundColor: colors.card }]}
                  onPress={() => handlePhoneChange(r.phone)}
                  accessibilityRole="button"
                  testID={`data-recent-${r.phone}`}
                >
                  <Feather name="clock" size={13} color={colors.mutedForeground} />
                  <Text style={[styles.quickChipText, { color: colors.foreground }]}>
                    {formatNgPhone(r.phone)}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          )}

          {/*
            The network, stated rather than asked for.

            `providerNetwork` is the telco's own answer and is the only thing that is right about
            a ported line, so when it arrives it is shown as confirmed. Before that, the prefix
            guess is shown as a guess. The picker is only offered as a correction.
          */}
          {network && !showNetworkPicker && (
            <TouchableOpacity
              style={[styles.detectedRow, { borderColor: colors.border, backgroundColor: colors.card }]}
              onPress={() => setShowNetworkPicker(true)}
              accessibilityRole="button"
              testID="data-detected-network"
            >
              <ProviderMark id={network} kind="network" size={24} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.detectedLabel, { color: colors.foreground }]}>
                  {networkLabel(network as any)}
                </Text>
                <Text style={[styles.detectedHint, { color: colors.mutedForeground }]}>
                  {providerNetwork ? 'Confirmed on this line' : 'Detected from the number'}
                </Text>
              </View>
              <Text style={[styles.changeLink, { color: colors.primary }]}>Change</Text>
            </TouchableOpacity>
          )}

          {(!network || showNetworkPicker) && (
            <View style={{ gap: 8 }}>
              <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Network</Text>
              <View style={styles.networkRow}>
                {NETWORKS.map((n) => (
                  <TouchableOpacity
                    key={n.id}
                    style={[styles.networkBtn, { borderColor: network === n.id ? n.bg : colors.border, backgroundColor: network === n.id ? `${n.bg}18` : colors.card, borderRadius: colors.radius }]}
                    onPress={() => { setNetwork(n.id); setPlanId(''); setShowNetworkPicker(false); }}
                    accessibilityRole="button"
                    accessibilityState={{ selected: network === n.id }}
                  >
                    <ProviderMark id={n.id} kind="network" size={26} />
                    <Text style={[styles.networkLabel, { color: colors.foreground }]}>{n.label}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          )}
        </View>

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

          {!phoneReady && (
            <View style={[styles.notice, { borderColor: colors.border, backgroundColor: colors.muted }]}>
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
                Enter the full phone number to see the plans available on that line.
              </Text>
            </View>
          )}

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

              <View style={{ gap: 10 }}>
                {visiblePlans.map((p) => {
                  const selected = planId === p.planId;
                  return (
                    <TouchableOpacity
                      key={p.planId}
                      style={[
                        styles.planRow,
                        {
                          borderColor: selected ? colors.primary : colors.border,
                          backgroundColor: selected ? `${colors.primary}10` : colors.card,
                          borderRadius: colors.radius,
                        },
                      ]}
                      onPress={() => setPlanId(p.planId)}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                    >
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text style={[styles.planLabel, { color: selected ? colors.primary : colors.foreground }]}>
                          {p.headline}
                        </Text>
                        {/*
                          The provider's extra wording, capped at two lines. Kept
                          because for some bundles it is the whole product ("+ 1GB
                          YouTube Night"), truncated because for others it is a list of
                          nine apps.
                        */}
                        {p.detail ? (
                          <Text style={[styles.planDesc, { color: colors.mutedForeground }]} numberOfLines={2}>
                            {p.detail}
                          </Text>
                        ) : null}
                        <Text style={[styles.planValidity, { color: colors.mutedForeground }]}>{p.validity}</Text>
                      </View>
                      <View style={{ alignItems: 'flex-end', gap: 4 }}>
                        <Text style={[styles.planAmount, { color: selected ? colors.primary : colors.foreground }]}>
                          ₦{p.price.toLocaleString()}
                        </Text>
                        {/*
                          The admin-set discount for THIS plan, priced from the same rules
                          the server charges from. Rendered only when there is one, so a
                          plan with no rule carries no empty badge frame.
                        */}
                        {(() => {
                          const badge = discountBadge(
                            quoteDiscount({
                              kind: 'data',
                              faceValue: p.price,
                              biller: network ?? undefined,
                              planId: p.planId,
                              rules: discountRules,
                            }),
                          );
                          return badge ? (
                            <View style={[styles.planBadge, { backgroundColor: `${colors.success}1A` }]}>
                              <Text style={[styles.planBadgeText, { color: colors.success }]}>{badge}</Text>
                            </View>
                          ) : null;
                        })()}
                      </View>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>
          )}
        </View>

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}

        {/*
          The amount is on the button.

          There used to be a summary strip above it repeating the size, validity and price of the
          plan already highlighted a few rows up, and then a button that said "Buy Data" — so the
          one moment the customer commits money was the one place the amount was not written.
          Naming it here removes the duplicate and puts the figure where the decision is made.
        */}
        <Button
          title={chosenPlan ? `Pay ₦${chosenPlan.price.toLocaleString()}` : 'Buy Data'}
          onPress={handleBuy}
          loading={loading}
          size="lg"
          disabled={!chosenPlan}
        />
        {chosenPlan && (
          <Text style={[styles.ctaCaption, { color: colors.mutedForeground }]}>
            {chosenPlan.size} · {chosenPlan.validity} · {formatNgPhone(phoneNumber)}
          </Text>
        )}
      </ScrollView>
      <CheckoutSheet
        visible={reviewOpen}
        onClose={() => { setReviewOpen(false); setPinError(''); }}
        onAuthorize={(pin) => void submitPurchase(pin)}
        biometricScope="transfer"
        onBiometricAuthorized={(nonce) => void submitPurchase(undefined, nonce)}
        processing={loading}
        error={pinError}
        amount={chosenPlan ? chosenPlan.price : 0}
        productName={chosenPlan ? `${chosenPlan.size} · ${chosenPlan.validity}` : 'Data plan'}
        brandId={network ?? undefined}
        brandKind="network"
        discountKind="data"
        discountBiller={network ?? undefined}
        discountPlanId={chosenPlan?.planId}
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
   * A full-width row per plan, not a third-width tile.
   *
   * The tiles were 30% wide with the provider's whole bundle description as the title,
   * which is what produced the eight-line cards. A row gives the name somewhere to go
   * and puts the price where a customer compares it — on the right, aligned down the list.
   */
  planRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderWidth: 1.5,
  },
  planLabel: { fontFamily: 'Outfit_700Bold', fontSize: 17 },
  planDesc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 16 },
  planValidity: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5 },
  planAmount: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  planBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 },
  planBadgeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 10.5 },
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
  ctaCaption: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, textAlign: 'center', marginTop: -8 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  successContainer: { flex: 1, alignItems: 'center', gap: 12, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});
