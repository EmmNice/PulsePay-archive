import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { MenuIcon } from '@/components/MenuList';
import { useColors } from '@/hooks/useColors';
import { api, ApiError, newIdempotencyKey } from '@/lib/api';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';
import { describePinOutcome } from '@/lib/pinOutcome';
import { FormInput } from '@/components/FormInput';
// Via the local re-export, matching every other screen. See `lib/kycTier2.ts`.
import { isValidNigerianPostcode } from '@/lib/kycTier2';
import { toUserMessage } from '@/lib/errors';
import type { Card, CardPricing, IssuanceQuote } from '@/lib/types';
import {
  isCardIssuanceProjection,
  isReviewIssuanceStatus,
  isTerminalIssuanceStatus,
  issuanceCustomerMessage,
  issuancePollInterval,
  type CardIssuanceProjection,
} from '@/lib/cardIssuance';
import {
  clearActiveCardIssuance,
  loadActiveCardIssuance,
  saveActiveCardIssuance,
  type PersistedCardIssuance,
} from '@/lib/cardIssuanceStorage';
import { CardItem, MastercardMark, VerveMark, VisaMark } from '@/components/CardItem';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { CARD_SECTION_ROUTES } from '@/context/CardSessionContext';
import { useAuth } from '@/context/AuthContext';

/**
 * Create a virtual card. A close port of web's create screen, with the same fees and disclosure.
 *
 * The server's KYC Tier 2 (`KYC_TIER_REQUIRED`) and one-card-per-currency (`CARD_LIMIT_REACHED`)
 * rules are stated before the button, so the customer is not offered a card that will be refused.
 */
const CURRENCIES = [
  {
    id: 'USD' as const,
    title: 'USD card',
    hint: 'For global online payments',
    flag: '🇺🇸',
  },
  {
    id: 'NGN' as const,
    title: 'Naira card',
    hint: 'For local Nigerian payments',
    flag: '🇳🇬',
  },
];

/** The server's own threshold. A client gate that differs from it is worse than none. */
const MIN_CARD_TIER = 2;

const naira = (amount: number, dp = 2) =>
  `₦${amount.toLocaleString('en-NG', { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;

function CreateCardScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { user } = useAuth();

  const [currency, setCurrency] = useState<'USD' | 'NGN'>('NGN');
  /*
   * The card scheme, USD only. The customer chooses it because some merchants accept one network
   * and not the other. Naira has no choice: Verve is the only naira scheme the issuer supports.
   */
  const [network, setNetwork] = useState<'MASTERCARD' | 'VISA'>('MASTERCARD');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  /*
   * The one-field postcode prompt. Starts empty: the code goes to the card issuer as the customer's
   * address, and a guessed prefill tends to be accepted unread. See `isValidNigerianPostcode`.
   */
  // The review-and-authorise sheet, which collects the transaction PIN. See `priceRows`.
  const [reviewOpen, setReviewOpen] = useState(false);
  const [pinError, setPinError] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);
  const [activeIssuance, setActiveIssuance] = useState<PersistedCardIssuance | null>(null);
  const handledTerminalIssuance = useRef<string | null>(null);

  // The request survives this component and even an app restart. Restoring only the opaque
  // owner-checked ID avoids persisting card data while still letting this screen resume progress.
  useEffect(() => {
    const userId = user?.id == null ? null : String(user.id);
    if (!userId) return;
    let mounted = true;
    void loadActiveCardIssuance(userId).then((saved) => {
      if (mounted && saved) setActiveIssuance(saved);
    });
    return () => { mounted = false; };
  }, [user?.id]);

  // A changed quote intent must never reuse the key minted for different card details. An unchanged
  // retry keeps it; opening confirmation below mints at most once.
  useEffect(() => {
    setIdempotencyKey(null);
  }, [currency, network]);

  const [postcodeOpen, setPostcodeOpen] = useState(false);
  const [postcode, setPostcode] = useState('');
  const [postcodeError, setPostcodeError] = useState('');
  const [postcodeSaving, setPostcodeSaving] = useState(false);

  const savePostcode = async () => {
    setPostcodeError('');
    if (!isValidNigerianPostcode(postcode)) {
      setPostcodeError('A Nigerian postcode is 6 digits, like 100001');
      return;
    }
    setPostcodeSaving(true);
    try {
      await api.post('/api/cards/postal-code', { postalCode: postcode.trim() });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setPostcodeOpen(false);
      setPostcode('');
      /*
       * Re-ask about eligibility. The postcode clears `missingCardDetails`, but the issuer's
       * verdict comes next, and the "setting up your card profile" state polls until it resolves.
       */
      await queryClient.invalidateQueries({ queryKey: ['cards-eligibility'] });
    } catch (err) {
      setPostcodeError(toUserMessage(err, 'card'));
    } finally {
      setPostcodeSaving(false);
    }
  };

  const profileQ = useQuery<{ kycTier?: number | null }>({
    queryKey: ['auth-user'],
    queryFn: () => api.get('/api/auth/user'),
    staleTime: 60_000,
  });

  /*
   * The price, from the server, which owns the FX rate. The button stays disabled until it loads,
   * so nobody is charged a figure they were not shown.
   */
  const pricingQ = useQuery<CardPricing>({
    queryKey: ['cards-pricing'],
    queryFn: () => api.get('/api/cards/pricing'),
    staleTime: 5 * 60_000,
  });

  /*
   * Existing cards, so a held currency shows as taken. Polled every five seconds while any card is
   * pending, so the issuance resolves on screen, and stops once nothing is pending.
   */
  const cardsQ = useQuery<Card[]>({
    queryKey: ['cards'],
    queryFn: () => api.get('/api/cards'),
    staleTime: 30_000,
    refetchInterval: (query) =>
      (query.state.data ?? []).some((c) => c.status === 'pending') ? 5_000 : false,
  });

  const issuanceQ = useQuery<CardIssuanceProjection>({
    queryKey: ['card-issuance', activeIssuance?.issuanceId],
    queryFn: () => api.get<CardIssuanceProjection>(
      `/api/cards/issuances/${encodeURIComponent(activeIssuance!.issuanceId)}`,
    ),
    enabled: !!activeIssuance?.issuanceId,
    staleTime: 0,
    refetchInterval: (query) => issuancePollInterval(query.state.data),
  });
  const issuanceProjection = issuanceQ.data;
  const issuanceInProgress = !!activeIssuance
    && (!issuanceProjection || !isTerminalIssuanceStatus(issuanceProjection.status));

  useEffect(() => {
    if (!issuanceProjection
      || (!isTerminalIssuanceStatus(issuanceProjection.status) && !isReviewIssuanceStatus(issuanceProjection.status))) return;
    const terminalKey = `${issuanceProjection.issuanceId}:${issuanceProjection.status}`;
    if (handledTerminalIssuance.current === terminalKey) return;
    handledTerminalIssuance.current = terminalKey;

    // Review states remain durably tracked and continue low-frequency owner polling.
    // Clear only after financial settlement: a usable card or an exactly-once refund.
    if (isTerminalIssuanceStatus(issuanceProjection.status)) {
      void clearActiveCardIssuance().catch(() => {});
      setIdempotencyKey(null);
    }
    void queryClient.invalidateQueries({ queryKey: ['cards'] });
    void queryClient.invalidateQueries({ queryKey: ['wallet'] });
    if (issuanceProjection.status === 'SUCCEEDED') {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
  }, [issuanceProjection, queryClient]);

  const tier = profileQ.data?.kycTier ?? 0;
  const tierKnown = profileQ.data !== undefined;
  const needsTier = tierKnown && tier < MIN_CARD_TIER;

  /*
   * Details only the customer can supply, asked before they tap pay. The server checks eligibility
   * before charging, so no money is at risk, but the missing field belongs on screen before the
   * button.
   *
   * The gap is almost always a postcode: Swerv requires one and 9PSB never did, so older customers
   * have none. Both currencies are Swerv cards and need the same details.
   */
  const detailsQ = useQuery<{ code: string; message: string; missingDetails?: string[] }>({
    queryKey: ['cards-eligibility', currency],
    queryFn: () => api.get(`/api/cards/eligibility?currency=${currency}`),
    enabled: tierKnown && tier >= MIN_CARD_TIER,
    staleTime: 30_000,
    /*
     * Poll every five seconds while the issuer has not answered, because a background sweep
     * registers the card profile. Returns `false`, not `undefined`, once answered so polling stops.
     */
    refetchInterval: (query) => {
      const code = query.state.data?.code;
      return code === 'ISSUER_KYC_PENDING' || code === 'ISSUER_CUSTOMER_MISSING' ? 5_000 : false;
    },
  });
  /*
   * Asked for both currencies: the naira card is a Swerv Verve card and needs the same address and
   * postcode as USD.
   */
  const needsDetails = detailsQ.data?.code === 'CARD_DETAILS_REQUIRED';

  /*
   * The postcode alone, asked here instead of sending the customer to the profile screen. Only when
   * the postcode is the only gap; a missing street or state needs the full form.
   */
  const missingDetails = detailsQ.data?.missingDetails ?? [];
  const postcodeIsTheOnlyGap =
    needsDetails && missingDetails.length === 1 && missingDetails[0] === 'postalCode';

  /*
   * The issuer is still deciding, or has refused. Both block the CTA, since the route would reject
   * the attempt. Split because the advice differs: one is worth waiting for, the other never
   * resolves.
   */
  const issuerCode = detailsQ.data?.code;
  const issuerPending =
    issuerCode === 'ISSUER_KYC_PENDING' || issuerCode === 'ISSUER_CUSTOMER_MISSING';
  const issuerRefused =
    issuerCode === 'ISSUER_KYC_REJECTED' ||
    issuerCode === 'ISSUER_KYC_ACTION_REQUIRED' ||
    issuerCode === 'ISSUER_NOT_CONFIGURED';
  // A USD card needs an ID photo and a passport photograph; this one the customer can fix in-app.
  const usdDocumentsNeeded = issuerCode === 'ISSUER_USD_DOCUMENTS_REQUIRED';

  const liveCards = (cardsQ.data ?? []).filter((c) => c.status !== 'terminated');
  const heldCurrencies = new Set(liveCards.map((c) => (c.currency ?? '').toUpperCase()));
  const selectedHeld = heldCurrencies.has(currency);

  /*
   * A card for this currency whose issuance has not finished. The issuer confirms shortly after
   * `POST /cards` (about six seconds for naira Verve) and the row exists throughout. Kept apart
   * from `selectedHeld` so the screen does not call it live; both block a second creation.
   */
  const pendingCard = liveCards.find(
    (c) => (c.currency ?? '').toUpperCase() === currency && c.status === 'pending',
  );

  /*
   * The live issuance quote for the selected currency. Separate from the five-minute cached
   * `['cards-pricing']` list: `staleTime: 0`, refreshed inside the server's TTL, keyed on currency.
   */
  const quoteQ = useQuery<IssuanceQuote>({
    queryKey: ['cards-issuance-quote', currency],
    queryFn: () => api.get<IssuanceQuote>(`/api/cards/issuance-quote?currency=${currency}`),
    staleTime: 0,
    refetchInterval: 60_000,
  });

  const pricing = pricingQ.data;
  const quote = quoteQ.data;
  const issuance = pricing?.issuance?.[currency];
  const maintenance = pricing?.maintenance?.[currency];

  const readinessLoading =
    profileQ.isLoading ||
    cardsQ.isLoading ||
    pricingQ.isLoading ||
    quoteQ.isLoading ||
    (tierKnown && tier >= MIN_CARD_TIER && detailsQ.isLoading);
  const readinessError =
    profileQ.isError ||
    cardsQ.isError ||
    pricingQ.isError ||
    quoteQ.isError ||
    (tierKnown && tier >= MIN_CARD_TIER && detailsQ.isError);
  const eligibilityReady =
    tierKnown && tier >= MIN_CARD_TIER && detailsQ.isSuccess && issuerCode === 'ELIGIBLE';
  const blocked =
    readinessLoading ||
    readinessError ||
    !eligibilityReady ||
    needsTier ||
    needsDetails ||
    issuerPending ||
    issuerRefused ||
    usdDocumentsNeeded ||
    issuanceInProgress ||
    selectedHeld ||
    !pricing ||
    !quote ||
    !cardsQ.isSuccess;

  /**
   * Review and authorise in `CheckoutSheet`, the sheet every other money flow uses.
   *
   * Creating a card is an immediate non-refundable debit that starts a recurring charge, so the
   * server requires the transaction PIN. The fee disclosure is passed as `rows`.
   */
  const priceRows = () => {
    const priced = issuance?.priced ?? '';
    // The applied rate, shown only when the server quoted one. `baseRate` is nullable.
    const showRate =
      currency === 'USD' && quote?.baseRate !== null && quote?.baseRate !== undefined;
    // The recurring charge is a row carrying amount and cadence ("$1 every 30 days"), because
    // `CheckoutSheet` has no free-text note.
    const maintenanceRow =
      currency === 'USD' && maintenance?.priced
        ? maintenance.everyDays
          ? `${maintenance.priced} every ${maintenance.everyDays} days`
          : maintenance.priced
        : null;

    return {
      rows: [
        { label: 'Card', value: currency === 'USD' ? 'USD virtual card' : 'Naira virtual card' },
        ...(currency === 'USD' && network ? [{ label: 'Network', value: network }] : []),
        ...(priced ? [{ label: 'Issuance fee', value: priced }] : []),
        ...(showRate ? [{ label: 'Rate applied', value: `${naira(quote!.baseRate!)} = $1` }] : []),
        ...(maintenanceRow
          ? [{ label: 'Monthly maintenance', value: maintenanceRow, muted: true }]
          : []),
      ],
      // The naira figure, because naira is what leaves the wallet.
      amountNgn: currency === 'USD' && quote ? quote.amountNgn : (issuance?.amountNgn ?? 0),
    };
  };

  const handleCreate = async (pin?: string, biometricAuthorization?: string) => {
    setError('');
    setPinError('');
    setLoading(true);
    try {
      const requestIdempotencyKey = idempotencyKey ?? newIdempotencyKey();
      if (!idempotencyKey) setIdempotencyKey(requestIdempotencyKey);
      const response = await api.post<CardIssuanceProjection | Card>('/api/cards/create', {
        currency,
        // USD only. The server ignores it for naira rather than refusing, so an older client works.
        ...(currency === 'USD' ? { network } : {}),
        /*
         * The naira amount shown to the customer. The server recomputes and returns 409
         * CARD_PRICE_CHANGED if it disagrees, so a rate change cannot charge a price nobody saw.
         */
        expectedNgn: quote!.amountNgn,
        // Sent with the request and never verified client-side. The server checks it once, as part
        // of the debit.
        ...(pin ? { pin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      }, { idempotencyKey: requestIdempotencyKey });
      setIdempotencyKey(null);
      setReviewOpen(false);

      // New servers acknowledge durable work with 202. Keep its ID, show progress, and do not
      // celebrate or navigate as though a usable card already exists. Old servers may still return
      // a VirtualCard directly, which remains a completed legacy success path.
      if (isCardIssuanceProjection(response)) {
        const saved = { userId: String(user?.id ?? ''), issuanceId: response.issuanceId, currency: response.currency };
        setActiveIssuance(saved);
        queryClient.setQueryData(['card-issuance', response.issuanceId], response);
        await saveActiveCardIssuance(saved).catch(() => {
          // Persistence is a resume aid. A storage failure must never turn an already accepted,
          // fee-debited server request into a client-visible creation failure.
        });
        await queryClient.invalidateQueries({ queryKey: ['cards'] });
        await queryClient.invalidateQueries({ queryKey: ['wallet'] });
        return;
      }

      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      // Legacy immediate creation: the list and wallet changed synchronously.
      await queryClient.invalidateQueries({ queryKey: ['cards'] });
      await queryClient.invalidateQueries({ queryKey: ['wallet'] });
      router.replace('/(tabs)/cards');
    } catch (err: any) {
      /*
       * The price moved between preview and confirmation. Re-quote and show an inline error rather
       * than the generic card error, matching card-detail.tsx's FX_RATE_CHANGED branch.
       */
      if (err instanceof ApiError && err.code === 'CARD_PRICE_CHANGED') {
        setIdempotencyKey(null);
        setReviewOpen(false);
        await queryClient.invalidateQueries({ queryKey: ['cards-issuance-quote'] });
        await queryClient.invalidateQueries({ queryKey: ['cards-pricing'] });
        setError('The price changed. Please check the new amount and confirm again.');
        return;
      }
      /*
       * A PIN problem stays on the keypad; anything else goes back to the form.
       * `describePinOutcome` is the shared classifier and carries `attemptsLeft`, since money-out
       * locks for 24 hours after the fourth wrong entry. A customer with no PIN is offered
       * `sendToPinSetup`.
       */
      const outcome = describePinOutcome(err, 'card');
      if (outcome.sendToPinSetup) {
        setReviewOpen(false);
        setPinError('');
        setError(outcome.message);
        return;
      }
      if (outcome.keepPinOpen) {
        setPinError(outcome.message);
        return;
      }
      setReviewOpen(false);
      setError(outcome.message);
    } finally {
      setLoading(false);
    }
  };

  const ctaLabel = () => {
    if (issuanceInProgress) return `Creating your ${activeIssuance?.currency ?? currency} card…`;
    if (readinessLoading) return 'Checking card availability…';
    if (readinessError) return 'Card creation unavailable';
    if (!pricing || !quote) return 'Current price unavailable';
    if (needsTier) return 'Tier 2 verification needed';
    // Says what is happening rather than what is impossible: this one clears itself.
    if (issuerPending) return 'Setting up your card profile…';
    if (issuerRefused) return 'Card profile needs attention';
    if (usdDocumentsNeeded) return 'Add your ID to continue';
    if (postcodeIsTheOnlyGap) return 'Add your postcode to continue';
    // The pending case gets its own label: "you already have one" reads as a refusal, and the
    // customer has in fact just bought this one.
    if (pendingCard) return `Creating your ${currency} card…`;
    if (selectedHeld) return `You already have a ${currency} card`;
    if (!issuance || issuance.amountNgn === 0) return `Create ${currency} Card`;
    return currency === 'USD'
      ? `Create USD Card — ${quote ? naira(quote.amountNgn) : issuance.priced}`
      : `Create NGN Card — ${naira(issuance.amountNgn)}`;
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 12, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back} hitSlop={10}>
          <Feather name="arrow-left" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>New Card</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView
        // 48 rather than 32 so the CTA clears a gesture nav bar; the inset handles the notch and
        // home-indicator differences.
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 48 }]}
        showsVerticalScrollIndicator={false}
      >
        <View>
          <Text style={[styles.h2, { color: colors.foreground }]}>New virtual card</Text>
          <Text style={[styles.sub, { color: colors.mutedForeground }]}>
            Choose the currency you want to spend in.
          </Text>
        </View>

        <View style={[styles.segment, { backgroundColor: colors.card, borderColor: colors.border }]} accessibilityRole="radiogroup">
          {CURRENCIES.map((c) => {
            const held = heldCurrencies.has(c.id);
            const selected = currency === c.id;
            return (
              <TouchableOpacity
                key={c.id}
                // Switching currency clears the error: a failure belongs to one currency's card.
                onPress={() => {
                  if (held) return;
                  setError('');
                  setIdempotencyKey(null);
                  setCurrency(c.id);
                }}
                disabled={held}
                activeOpacity={0.8}
                accessibilityRole="radio"
                accessibilityState={{ checked: selected, disabled: held }}
                testID={`button-currency-${c.id}`}
                style={[
                  styles.segmentItem,
                  selected && { backgroundColor: colors.background, borderColor: colors.border },
                  held && { opacity: 0.5 },
                ]}
              >
                <Text style={styles.flag}>{c.flag}</Text>
                <Text style={[styles.segmentText, { color: selected ? colors.foreground : colors.mutedForeground }]}>
                  {c.title}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>

        <View style={styles.preview} pointerEvents="none">
          <CardItem
            card={{
              id: 0,
              cardId: 'preview',
              maskedNumber: '',
              expiryMonth: '',
              expiryYear: '',
              currency,
              balance: 0,
              status: 'active',
              nameOnCard: [user?.firstName, user?.lastName].filter(Boolean).join(' ').toUpperCase() || null,
              cardType: currency === 'USD' ? network : 'VERVE',
            } as Card}
            showMasked={false}
          />
        </View>
        <Text style={[styles.tileHint, { color: colors.mutedForeground, textAlign: 'center' }]}>
          {heldCurrencies.has(currency)
            ? 'You already have one. Terminate it to create another.'
            : CURRENCIES.find((c) => c.id === currency)?.hint}
        </Text>

        {/*
          A dollar card can be Mastercard or Visa; a naira card is always Verve, so it is shown as a
          fact.
        */}
        <View style={{ gap: 8 }}>
          <Text style={[styles.feeHeadText, { color: colors.mutedForeground }]}>CARD NETWORK</Text>
          <View style={[styles.networkGroup, { backgroundColor: colors.card, borderColor: colors.border }]}>
            {(currency === 'USD' ? (['MASTERCARD', 'VISA'] as const) : (['VERVE'] as const)).map((n, i, all) => {
              const selected = currency === 'USD' ? network === n : true;
              const label = n === 'MASTERCARD' ? 'Mastercard' : n === 'VISA' ? 'Visa' : 'Verve';
              const hint =
                n === 'MASTERCARD'
                  ? 'Widely accepted for international payments'
                  : n === 'VISA'
                    ? 'Accepted by some merchants that decline Mastercard'
                    : 'For payments in Nigeria';
              return (
                <TouchableOpacity
                  key={n}
                  // Same rule as the currency: changing the product clears a product-specific error.
                  onPress={() => {
                    if (n === 'VERVE') return;
                    setError('');
                    setIdempotencyKey(null);
                    setNetwork(n);
                  }}
                  disabled={n === 'VERVE'}
                  activeOpacity={0.8}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected }}
                  accessibilityLabel={label}
                  testID={`button-network-${n}`}
                  style={[
                    styles.networkRow,
                    i < all.length - 1 && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
                  ]}
                >
                  <View style={styles.networkChip}>
                    {n === 'MASTERCARD' ? (
                      <MastercardMark size={18} wordmark={false} />
                    ) : n === 'VISA' ? (
                      <VisaMark width={34} color="#1A1F71" />
                    ) : (
                      <VerveMark height={14} />
                    )}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.networkLabel, { color: colors.foreground }]}>{label}</Text>
                    <Text style={[styles.tileHint, { color: colors.mutedForeground }]}>{hint}</Text>
                  </View>
                  <View style={[styles.radio, { borderColor: selected ? colors.primary : colors.border }]}>
                    {selected ? <View style={[styles.radioDot, { backgroundColor: colors.primary }]} /> : null}
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
          {currency === 'USD' ? (
            <Text style={[styles.tileHint, { color: colors.mutedForeground }]}>
              Same price either way. You cannot change the network after the card is created.
            </Text>
          ) : null}
        </View>

        {/*
          The fee table. Creating a card is an immediate wallet debit, so the price is shown before
          the customer commits.
        */}
        <View
          style={[
            styles.feeCard,
            { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 },
          ]}
        >
          <View style={[styles.feeHead, { borderBottomColor: colors.border }]}>
            <Text style={[styles.feeHeadText, { color: colors.mutedForeground }]}>
              {currency === 'USD' ? 'PRICING · USD' : 'PRICING · NGN'}
            </Text>
          </View>
          <View style={styles.feeRow}>
            <View style={styles.feeLabelWrap}>
              <Text style={[styles.feeLabel, { color: colors.foreground }]}>Card creation</Text>
              <Text style={[styles.feeSub, { color: colors.mutedForeground }]}>One-off</Text>
            </View>
            {/*
              The dollar price only. The naira is not shown here. It has its own row below, fed by a
              live quote, so this row cannot date or wrap.
            */}
            <Text style={[styles.feeValue, { color: colors.foreground }]}>
              {pricingQ.isLoading ? '…' : !issuance ? 'Unavailable' : issuance.priced}
            </Text>
          </View>

          {/*
            What leaves the wallet in naira, and the rate used. A USD card is priced in dollars and
            paid in naira.
          */}
          {currency === 'USD' && (
            <>
              <View style={[styles.feeRow, { borderTopColor: colors.border, borderTopWidth: 1 }]}>
                <View style={styles.feeLabelWrap}>
                  <Text style={[styles.feeSub, { color: colors.mutedForeground }]}>You pay</Text>
                </View>
                <Text style={[styles.feeValue, { color: colors.foreground }]} testID="text-issuance-ngn">
                  {quoteQ.isLoading || !quote ? '…' : naira(quote.amountNgn)}
                </Text>
              </View>
              <View style={[styles.feeRow, { borderTopColor: colors.border, borderTopWidth: 1 }]}>
                <View style={styles.feeLabelWrap}>
                  <Text style={[styles.feeSub, { color: colors.mutedForeground }]}>Rate applied</Text>
                </View>
                <Text style={[styles.feeSub, { color: colors.mutedForeground }]} testID="text-issuance-rate">
                  {quoteQ.isLoading || !quote || quote.baseRate === null
                    ? '…'
                    : `${naira(quote.baseRate)} = $1`}
                </Text>
              </View>
            </>
          )}
        </View>

        {/*
          The feature banner. The maintenance fee is disclosed in the confirmation sheet, next to
          the button that starts it.
        */}
        {currency === 'USD' ? (
          <View
            style={[
              styles.feature,
              { backgroundColor: `${colors.primary}0D`, borderColor: `${colors.primary}26`, borderRadius: 16 },
            ]}
          >
            <MenuIcon name="globe" />
            <View style={styles.featureBody}>
              <Text style={[styles.featureTitle, { color: colors.foreground }]}>
                Unlock Global Payments
              </Text>
              <Text style={[styles.featureText, { color: colors.mutedForeground }]}>
                Spend limitlessly on international subscriptions and stores—funded instantly
                from Naira.
              </Text>
            </View>
          </View>
        ) : (
          <View
            style={[
              styles.feature,
              { backgroundColor: `${colors.primary}0D`, borderColor: `${colors.primary}26`, borderRadius: 16 },
            ]}
          >
            <MenuIcon name="shopping-bag" />
            <View style={styles.featureBody}>
              <Text style={[styles.featureTitle, { color: colors.foreground }]}>
                Shop Anywhere in Nigeria
              </Text>
              <Text style={[styles.featureText, { color: colors.mutedForeground }]}>
                Pay in Naira with no conversion and no recurring fee—straight from your
                wallet.
              </Text>
            </View>
          </View>
        )}

        {/* Tier 2, when outstanding, with a route to complete it. */}
        {needsTier && (
          <TouchableOpacity
            style={[styles.notice, { backgroundColor: `${colors.warning}14`, borderRadius: 14 }]}
            onPress={() => router.push('/kyc')}
            accessibilityRole="button"
          >
            <Feather name="shield" size={16} color={colors.warning} />
            <Text style={[styles.noticeText, { color: colors.foreground }]}>
              {tier >= 1
                ? 'Virtual cards need Tier 2 verification (your NIN). Your BVN is already verified. Tap to continue.'
                : 'Virtual cards need Tier 2 verification. Start with your BVN, then your NIN.'}
            </Text>
            <Feather name="chevron-right" size={16} color={colors.warning} />
          </TouchableOpacity>
        )}

        {needsDetails && (
          <TouchableOpacity
            style={[styles.notice, { backgroundColor: `${colors.warning}14`, borderRadius: 14 }]}
            /*
             * One field opens a prompt; anything more opens the form, so the handler cannot always
             * navigate away.
             */
            onPress={() =>
              postcodeIsTheOnlyGap ? setPostcodeOpen(true) : router.push('/onboarding/profile')
            }
            accessibilityRole="button"
            testID="notice-card-details-required"
          >
            <Feather name="map-pin" size={16} color={colors.warning} />
            <Text style={[styles.noticeText, { color: colors.foreground }]}>
              {postcodeIsTheOnlyGap
                ? 'One last thing: we need your postcode. Tap to add it — it takes a second.'
                : (detailsQ.data?.message ??
                  'We need a little more detail on your profile before we can issue a USD card. Tap to add it.')}
            </Text>
            <Feather name="chevron-right" size={16} color={colors.warning} />
          </TouchableOpacity>
        )}

        {/*
          Waiting on the issuer. Not tappable, as there is nothing to do; the screen polls, so this
          replaces itself.
        */}
        {usdDocumentsNeeded && (
          <TouchableOpacity
            onPress={() => router.push('/card-usd-verify')}
            activeOpacity={0.8}
            accessibilityRole="button"
            style={[styles.notice, { backgroundColor: colors.accent, borderRadius: 14 }]}
            testID="notice-usd-documents"
          >
            <Feather name="camera" size={16} color={colors.accentForeground} />
            <Text style={[styles.noticeText, { color: colors.accentForeground, flex: 1 }]}>
              A USD card needs a photo of your ID and a passport photograph. Tap to add them.
            </Text>
            <Feather name="chevron-right" size={16} color={colors.accentForeground} />
          </TouchableOpacity>
        )}

        {issuerPending && (
          <View
            style={[styles.notice, { backgroundColor: `${colors.primary}14`, borderRadius: 14 }]}
            testID="notice-issuer-pending"
          >
            <ActivityIndicator size="small" color={colors.primary} />
            <Text style={[styles.noticeText, { color: colors.foreground }]}>
              We're setting up your card profile. This usually takes a minute — you don't need to
              do anything, and this screen will update itself.
            </Text>
          </View>
        )}

        {/*
          Refused or not available. The server's message is preferred, as only it knows which
          happened and why.
        */}
        {issuerRefused && (
          <View
            style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}
            testID="notice-issuer-refused"
          >
            <Feather name="alert-circle" size={16} color={colors.destructive} />
            <Text style={[styles.noticeText, { color: colors.foreground }]}>
              {detailsQ.data?.message ??
                'We could not set up a card profile for you. Please contact support and we will look into it.'}
            </Text>
          </View>
        )}

        {/*
          Still being created. Checked before the one-per-currency notice, because a pending card is
          not yet held.
        */}
        {activeIssuance && (
          <View
            style={[
              styles.notice,
              {
                backgroundColor: issuanceProjection?.status === 'SUCCEEDED'
                  ? `${colors.success}14`
                  : issuanceProjection && isTerminalIssuanceStatus(issuanceProjection.status)
                    ? `${colors.warning}14`
                    : `${colors.primary}14`,
                borderRadius: 14,
              },
            ]}
            testID="notice-durable-card-issuance"
          >
            {issuanceInProgress ? (
              <ActivityIndicator size="small" color={colors.primary} />
            ) : (
              <Feather
                name={issuanceProjection?.status === 'SUCCEEDED' ? 'check-circle' : 'alert-circle'}
                size={16}
                color={issuanceProjection?.status === 'SUCCEEDED' ? colors.success : colors.warning}
              />
            )}
            <View style={{ flex: 1, gap: 3 }}>
              <Text style={[styles.noticeText, { color: colors.foreground }]}>
                {issuanceProjection
                  ? issuanceCustomerMessage(issuanceProjection)
                  : issuanceQ.isError
                    ? 'Your card request is still recorded, but we could not refresh its progress. Check your connection; do not create another card.'
                    : `Restoring your ${activeIssuance.currency} card request…`}
              </Text>
              <Text style={[styles.explainText, { color: colors.mutedForeground }]}>
                Leaving this screen does not cancel it.
              </Text>
            </View>
          </View>
        )}

        {pendingCard && !needsTier && !activeIssuance && (
          <TouchableOpacity
            style={[styles.notice, { backgroundColor: `${colors.primary}14`, borderRadius: 14 }]}
            onPress={() => router.push('/(tabs)/cards')}
            accessibilityRole="button"
            testID="notice-card-issuing"
          >
            <ActivityIndicator size="small" color={colors.primary} />
            <Text style={[styles.noticeText, { color: colors.foreground }]}>
              Your {currency} card is being created. You've already paid — nothing else is needed,
              and it will appear in Cards as soon as it's ready. Tap to check.
            </Text>
            <Feather name="chevron-right" size={16} color={colors.primary} />
          </TouchableOpacity>
        )}

        {/* The per-currency limit, stated rather than left to the server to reject. */}
        {selectedHeld && !pendingCard && !needsTier && (
          <View style={[styles.explain, { backgroundColor: colors.muted, borderColor: colors.border, borderRadius: 14 }]}>
            <Text style={[styles.explainText, { color: colors.mutedForeground }]}>
              You already have a live {currency} card. PulsePay allows one card per currency —
              terminate the existing one from its Card Settings first, and withdraw any balance
              before you do.
            </Text>
          </View>
        )}

        {readinessError && (
          <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
            <Feather name="alert-circle" size={16} color={colors.destructive} />
            <Text style={[styles.noticeText, { color: colors.destructive }]}>
              We couldn't verify your card profile, existing cards, and current price. We won't
              create a card until those checks succeed—please check your connection and try again.
            </Text>
          </View>
        )}

        {error ? (
          <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
            <Feather name="alert-circle" size={16} color={colors.destructive} />
            <Text style={[styles.noticeText, { color: colors.destructive }]}>{error}</Text>
          </View>
        ) : null}

        <Button
          title={ctaLabel()}
          /*
           * Opens the review sheet; nothing is charged until the PIN is entered. The error is
           * cleared here so a previous failure is not left on screen behind the sheet.
           */
          onPress={() => {
            if (usdDocumentsNeeded) {
              router.push('/card-usd-verify');
              return;
            }
            setError('');
            setPinError('');
            if (!idempotencyKey) setIdempotencyKey(newIdempotencyKey());
            setReviewOpen(true);
          }}
          loading={loading || readinessLoading}
          size="lg"
          disabled={blocked && !usdDocumentsNeeded}
          icon={!blocked ? <Feather name="plus" size={16} color="#FFFFFF" /> : undefined}
        />

        {pricingQ.isLoading && (
          <View style={styles.pricingLoading}>
            <ActivityIndicator size="small" color={colors.mutedForeground} />
            <Text style={[styles.explainText, { color: colors.mutedForeground }]}>
              Checking today's price…
            </Text>
          </View>
        )}
      </ScrollView>

      {/*
        Review and authorise, in the same sheet as transfers and bill flows. `amount` is the naira
        figure because naira leaves the wallet; the dollar price is a row.
      */}
      <CheckoutSheet
        visible={reviewOpen}
        onClose={() => {
          setReviewOpen(false);
          setPinError('');
        }}
        onAuthorize={(pin) => void handleCreate(pin)}
        biometricScope="card_create"
        onBiometricAuthorized={(nonce) => void handleCreate(undefined, nonce)}
        processing={loading}
        /*
         * The server's message, unmodified. It carries the remaining attempts and the 24-hour
         * money-out restriction, so no local count is passed.
         */
        error={pinError}
        title={currency === 'USD' ? 'Create your USD card' : 'Create your naira card'}
        confirmLabel="Confirm & Pay"
        amount={priceRows().amountNgn}
        productName={currency === 'USD' ? 'USD virtual card' : 'Naira virtual card'}
        rows={priceRows().rows}
      />

      {/*
        The postcode prompt. A transparent modal, so the customer keeps their place in the card
        flow.
      */}
      <Modal
        visible={postcodeOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setPostcodeOpen(false)}
      >
        <View style={styles.postcodeBackdrop}>
          <View
            style={[styles.postcodeSheet, { backgroundColor: colors.card, borderRadius: 20 }]}
            testID="sheet-postcode"
          >
            <Text style={[styles.postcodeTitle, { color: colors.foreground }]}>
              What's your postcode?
            </Text>
            <Text style={[styles.postcodeBody, { color: colors.mutedForeground }]}>
              We need a postcode before we can issue your card. Six digits, for your area rather
              than your street — and we'll only ask once.
            </Text>
            <FormInput
              label="Postcode"
              placeholder="e.g. 100001"
              value={postcode}
              onChangeText={(t) => {
                setPostcode(t.replace(/[^0-9]/g, '').slice(0, 6));
                setPostcodeError('');
              }}
              keyboardType="number-pad"
              maxLength={6}
              autoFocus
              error={postcodeError || undefined}
              testID="input-postcode"
            />
            <Button
              title="Save and continue"
              onPress={() => void savePostcode()}
              loading={postcodeSaving}
              disabled={postcodeSaving}
              testID="button-save-postcode"
            />
            {/*
              A way out. The postcode is needed for a card, not to use the app, and the notice stays
              if declined.
            */}
            <Button
              title="Not now"
              variant="ghost"
              onPress={() => {
                setPostcodeOpen(false);
                setPostcodeError('');
              }}
            />
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  segment: { flexDirection: 'row', borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, padding: 4 },
  segmentItem: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 11, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: 'transparent' },
  segmentText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14.5 },
  preview: { alignItems: 'center' },
  networkGroup: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  networkRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 13 },
  networkChip: { width: 52, height: 34, borderRadius: 8, backgroundColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center' },
  networkLabel: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  radioDot: { width: 10, height: 10, borderRadius: 5 },
  // Centred rather than bottom-anchored, because the keyboard covers the lower half of the screen.
  postcodeBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.55)',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  postcodeSheet: { padding: 22, gap: 14 },
  postcodeTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 19 },
  postcodeBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20 },
  flex: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 16 },
  h2: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 21, letterSpacing: 0 },
  sub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, marginTop: 3 },

  tiles: { flexDirection: 'row', gap: 12 },
  // A miniature card face. Dark because both network marks are reversed artwork.
  networkSwatch: {
    height: 40,
    borderRadius: 8,
    backgroundColor: '#1C1C1E',
    alignItems: 'center',
    justifyContent: 'center',
  },
  tile: { flex: 1, padding: 14, borderWidth: 1.5, gap: 4 },
  tileTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  flag: { fontSize: 20 },
  badge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6 },
  badgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10, letterSpacing: 0.4 },
  tileTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14.5, marginTop: 6 },
  tileHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 16 },

  feeCard: { borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  feeHead: { paddingHorizontal: 14, paddingTop: 12, paddingBottom: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  feeHeadText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10.5, letterSpacing: 0.8 },
  feeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  feeDivider: { height: StyleSheet.hairlineWidth },
  feeLabelWrap: { flex: 1, gap: 1 },
  feeLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  feeSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  // Bold, because this is the figure the customer is deciding on.
  feeValue: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17, textAlign: 'right' },

  // The feature banner: a soft primary tint and matching border, so it reads as a highlight.
  feature: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, padding: 16, borderWidth: StyleSheet.hairlineWidth },
  featureIcon: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  featureBody: { flex: 1, gap: 3 },
  featureTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14 },
  featureText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },

  explain: { padding: 14, borderWidth: StyleSheet.hairlineWidth },
  explainText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 19 },

  notice: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 14 },
  noticeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, flex: 1, lineHeight: 18 },

  pricingLoading: { flexDirection: 'row', alignItems: 'center', gap: 8, justifyContent: 'center' },
});

/*
 * The screen is keyed on `useScreenInstance`, so leaving the route discards it and returning mounts
 * a fresh one with no leftover error, form state or open sheet. A remount avoids a hand-maintained
 * reset list. See the hook's docblock for why the trigger is route departure and not blur.
 */
export default function CreateCardScreenRoute() {
  return <CreateCardScreen key={useScreenInstance(CARD_SECTION_ROUTES)} />;
}
