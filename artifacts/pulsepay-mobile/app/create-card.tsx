import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { api, ApiError, newIdempotencyKey } from '@/lib/api';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';
import { describePinOutcome } from '@/lib/pinOutcome';
import { FormInput } from '@/components/FormInput';
// Via the local re-export, matching every other screen — see `lib/kycTier2.ts`.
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
 * Create a virtual card — a close port of web's create screen.
 *
 * ## Why it is a port and not an interpretation
 *
 * The two apps offered visibly different products for the same feature. Web showed
 * currency tiles, a fee table, and a plain-English paragraph explaining the FX
 * rate and what happens if a maintenance fee goes unpaid; mobile showed a single
 * hardcoded currency row and one sentence. Same account, same card, two different
 * levels of disclosure — and only one of them told the customer what they were
 * about to be charged.
 *
 * ## The two reasons a create attempt used to fail
 *
 * Both were client-side gates that disagreed with the server, so the customer was
 * invited to do something that was always going to be refused:
 *
 *   1. **Tier.** The server requires KYC Tier 2 (`KYC_TIER_REQUIRED`). Nothing here
 *      checked the tier at all, so a Tier 1 customer read the fees, tapped a button
 *      priced "$3", and got an error.
 *   2. **One card per currency.** The server permits one live card per currency
 *      (`CARD_LIMIT_REACHED`). Nothing here knew that, so somebody who already had
 *      a USD card was offered a second one.
 *
 * Both are now stated before the button rather than discovered after it.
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
   * The card scheme, USD only.
   *
   * A customer-visible property of the product they are paying for: some merchants take one network
   * and not the other, and the logo is printed on the card. It used to be decided by a deployment
   * environment variable, which made it an operator setting — the wrong owner for a choice only the
   * cardholder can make.
   *
   * Naira is not offered a choice because Verve is the only naira scheme the issuer supports, so a
   * picker there would be a control with one option.
   */
  const [network, setNetwork] = useState<'MASTERCARD' | 'VISA'>('MASTERCARD');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  /*
   * The one-field postcode prompt.
   *
   * Starts EMPTY, and that is a decision rather than an omission. It would be easy to prefill
   * a code derived from the customer's state — Lagos is 100001 — and ask them to confirm it.
   * That value goes to a licensed card issuer as a statement about where they live, a
   * prefilled field gets accepted rather than read, and a state holds hundreds of real
   * postcodes of which the one we guessed is almost certainly not theirs. A wrong code that
   * looks confirmed is worse than a blank one, so the customer types it. See
   * `isValidNigerianPostcode` for the full reasoning.
   */
  /*
   * The review-and-authorise sheet. Replaces a confirmation dialog that took no PIN — see
   * `priceRows` for why this flow now looks like every other money flow in the app.
   */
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

  // A changed quote intent must never reuse the key minted for different card details. An
  // unchanged retry deliberately keeps it; opening confirmation below mints at most once.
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
       * Re-ask about eligibility rather than assuming the postcode cleared it.
       *
       * Saving the postcode satisfies `missingCardDetails`, but the next gate is the issuer's
       * own verdict, which the server has only just been asked to fetch. Invalidating lets the
       * screen move to the "setting up your card profile" state on its own — and that state
       * polls, so the customer sees it resolve without touching anything.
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
   * What a card costs, from the server.
   *
   * The server owns the FX rate the USD price converts at, so the price cannot be
   * computed here. The button stays disabled until this loads — nobody is charged
   * a figure they were not shown first.
   */
  const pricingQ = useQuery<CardPricing>({
    queryKey: ['cards-pricing'],
    queryFn: () => api.get('/api/cards/pricing'),
    staleTime: 5 * 60_000,
  });

  /*
   * Existing cards, so a currency the customer already holds is shown as taken.
   *
   * Polled while any card is still being issued. Without that, "it will appear in Cards as soon as
   * it's ready" is only true if the customer closes the screen and comes back — which is the
   * behaviour the pending notice exists to stop them needing. The issuer confirms in seconds, so a
   * five-second poll resolves it while they are still looking at it, and stops the moment nothing is
   * pending rather than polling this screen forever.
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
   * ── Details only the customer can supply ─────────────────────────────────────
   *
   * Asked BEFORE the customer taps pay, not discovered by the refusal afterwards. Creating a card is a
   * non-refundable debit, so the server checks eligibility before charging anything and no money is at
   * risk either way — but "you cannot do this yet, here is the one field we need" belongs on the screen
   * before the button, not in an error after it.
   *
   * The gap is almost always a postcode. Swerv requires one, 9PSB requires a postcode nowhere, so it
   * was never collected and every customer who onboarded before the field existed has none. Tapping
   * goes to the profile step — the one screen that already writes their address — to add a single
   * field, which is why this is not a re-registration.
   *
   * Both currencies. Naira used to have no issuer-side requirement because it had no issuer; it is
   * now the same Swerv customer record as the dollar card, so it needs the same details.
   */
  const detailsQ = useQuery<{ code: string; message: string; missingDetails?: string[] }>({
    queryKey: ['cards-eligibility', currency],
    queryFn: () => api.get(`/api/cards/eligibility?currency=${currency}`),
    enabled: tierKnown && tier >= MIN_CARD_TIER,
    staleTime: 30_000,
    /*
     * Poll while the issuer has not answered.
     *
     * The card profile is registered by a background sweep, so "not eligible yet" becomes
     * "eligible" without anything happening on this screen. Without a poll the customer has
     * to leave and come back to discover that, which reads as a broken screen rather than a
     * short wait. Five seconds matches the `['cards']` poll used for a pending card.
     *
     * Returns `false` — not `undefined` — once the answer arrives, so a settled screen is not
     * quietly re-asking the server every five seconds forever.
     */
    refetchInterval: (query) => {
      const code = query.state.data?.code;
      return code === 'ISSUER_KYC_PENDING' || code === 'ISSUER_CUSTOMER_MISSING' ? 5_000 : false;
    },
  });
  /*
   * Asked for BOTH currencies, not just USD.
   *
   * This was `currency === 'USD' && …`, matching a server that short-circuited naira to "eligible".
   * When Swerv's Verve product became the naira card, naira started needing the same address and
   * postcode — and neither side was asking. So the screen offered a ₦2,500 card, took the tap, and
   * the server failed on the missing details with a generic "could not complete that card action".
   *
   * Asking per currency means the customer is told what is missing BEFORE they pay, which is the
   * whole point of having an eligibility endpoint.
   */
  const needsDetails = detailsQ.data?.code === 'CARD_DETAILS_REQUIRED';

  /*
   * The postcode alone — one field, asked here, instead of a trip to the profile screen.
   *
   * Since Tier 2 started keeping the address it collects, the only detail a newly verified
   * customer can be missing is the postcode, and only if they verified before that field
   * existed. Sending somebody to `/onboarding/profile` for it means a screen with seven
   * inputs, six of them already filled, to change one — and it leaves the card flow, which
   * is the part people read as "it didn't work".
   *
   * Deliberately conditioned on the postcode being the ONLY gap. A customer missing a street
   * or a state needs the full form; guessing which of several fields to prompt for one at a
   * time would be worse than the trip.
   */
  const missingDetails = detailsQ.data?.missingDetails ?? [];
  const postcodeIsTheOnlyGap =
    needsDetails && missingDetails.length === 1 && missingDetails[0] === 'postalCode';

  /*
   * The issuer is still making up its mind — or has refused.
   *
   * These codes were unhandled, and the effect was the worst kind of dead end. `blocked` did
   * not include them, so the CTA stayed live: the customer read "Create USD Card — ₦2,500",
   * tapped it, confirmed the charge, and got a generic failure from a route that had already
   * decided they were not eligible. Nothing was debited — the eligibility gate runs before
   * the fee — but nothing explained it either, so the reasonable conclusion was that the app
   * is broken, and the reasonable next action was to try again.
   *
   * Split into "waiting" and "refused" because the advice is opposite: one is worth waiting
   * for, the other never resolves on its own.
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
   * A card for this currency whose ISSUANCE has not finished yet.
   *
   * The issuer accepts a creation and confirms it moments later — a naira Verve card was measured
   * going ACTIVE about six seconds after `POST /cards`, and a card can sit `pending` for longer when
   * the issuer is slow. The row exists in `virtual_cards` throughout.
   *
   * Until now `pending` was folded into `selectedHeld` and the screen said "You already have a live
   * USD card. PulsePay allows one card per currency — terminate the existing one from its Card
   * Settings first". For a card that is still being created that is wrong twice over: it is not live,
   * and telling somebody to terminate the card they just paid for is the opposite of the advice they
   * need. The customer's reasonable reading is that it failed, so they leave and try again.
   *
   * Separated, so the two states can say different things. Both still block a second creation.
   */
  const pendingCard = liveCards.find(
    (c) => (c.currency ?? '').toUpperCase() === currency && c.status === 'pending',
  );

  /*
   * The live issuance quote for the selected currency.
   *
   * Separate from `['cards-pricing']`, which is a price list cached for five minutes — the right
   * behaviour for a price list and the wrong behaviour for a figure somebody is about to be
   * charged. `staleTime: 0` and a refresh inside the server's TTL, keyed on the currency so
   * switching NGN↔USD re-quotes.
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
   * Review and authorise, in the sheet every other money flow uses.
   *
   * ## Why this replaced a confirmation dialog
   *
   * Creating a card is an immediate, non-refundable wallet debit that also starts a recurring
   * charge, and it was the last such action in the app that took no transaction PIN — a text
   * dialog with a "Confirm & Pay" button and nothing to prove who was tapping it. The server
   * now requires the PIN, so the client has to collect one; `CheckoutSheet` is what the bank
   * transfer, the PulsePay-to-PulsePay transfer and all four bill flows already use, and a
   * sixth bespoke way of asking for the same four digits is how customers stop being able to
   * tell a real prompt from a fake one.
   *
   * The disclosure that lived in the dialog's message body survives as `rows`, which is a
   * better home for it: a labelled list of amounts rather than three sentences of prose, with
   * the recurring commitment stated next to the tap that begins it.
   */
  const priceRows = () => {
    const priced = issuance?.priced ?? '';
    /*
     * The applied rate, as a row rather than the sentence it used to be.
     *
     * Shown only when the server actually quoted one — `baseRate` is nullable, and "Rate
     * applied: ₦0 = $1" is worse than saying nothing.
     */
    const showRate =
      currency === 'USD' && quote?.baseRate !== null && quote?.baseRate !== undefined;
    /*
     * The recurring charge is disclosed as a ROW carrying both the amount and the cadence.
     *
     * `CheckoutSheet` has no free-text note, and an early draft of this change computed the
     * old dialog's sentence and then passed it nowhere — so the monthly maintenance fee was
     * silently dropped from the last screen before payment. Putting the cadence in the row
     * value keeps the whole commitment ("$1 every 30 days") next to the button that starts
     * it, which is where the sentence was trying to be.
     */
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
      /*
       * The naira figure, because naira is what leaves the wallet. "$3 will be debited" was
       * true about the price and silent about the amount: the customer confirmed a dollar
       * figure and a different-looking number left their account.
       */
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
         * What we showed the customer, in naira. The server recomputes and refuses with
         * 409 CARD_PRICE_CHANGED if it disagrees, so a rate change between preview and
         * confirmation cannot charge a price nobody saw. A check, not an instruction.
         */
        expectedNgn: quote!.amountNgn,
        /*
         * The authorisation, sent WITH the request and never verified client-side first. The
         * server checks it once, as part of performing the debit.
         */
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
       * The price moved between preview and confirmation.
       *
       * The fix is "look at the new number", not "try again", so this re-quotes and says so
       * rather than showing the generic card error — which would have the customer re-submitting
       * against a price that will keep being rejected. Matches card-detail.tsx's FX_RATE_CHANGED
       * branch: invalidate the rate query, set an inline error, no toast.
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
       *
       * `describePinOutcome` is the shared classifier the bill flows and both transfers use,
       * rather than a fourth local opinion about which codes mean "retry the PIN". It also
       * carries `attemptsLeft`, which matters here for the same reason it matters everywhere
       * else: the account locks money-out for 24 hours after the fourth wrong entry, and a
       * customer deserves to know they are on their third.
       *
       * `sendToPinSetup` is reachable now in a way it was not before. This route previously
       * took no PIN, so a customer who had never set one could buy a card; the server refuses
       * that now, and the honest response is to offer them the setup flow rather than an error.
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
        /*
         * `insets.bottom + 32` was not enough on a device with a gesture nav bar: the CTA sat
         * hard against it and the last few pixels were unreachable. 48 clears the bar with
         * room to breathe, and the inset still handles the notch/home-indicator difference
         * between devices.
         */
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
          The network. A dollar card can be Mastercard or Visa; a naira card is always Verve, so it is
          shown as a fact rather than a choice.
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
          THE FEE TABLE. Creating a card is an immediate, real wallet debit, so the
          price is on screen before the customer commits. Mobile previously showed
          no price at all — the fee simply appeared on their statement afterwards.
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
              The DOLLAR price only, on this row.
              
              This row once showed `$3 (≈ ₦4,950.00)` and the naira was removed, because a static
              naira figure "dates the moment it is rendered" and because appending it wrapped a
              two-word row onto three lines. Both objections still stand and both are respected:
              the naira has NOT come back to this row. It has its own row below, fed by a live
              quote that re-fetches and that the create request will reject if it goes stale — so
              it cannot date, and it cannot wrap.
            */}
            <Text style={[styles.feeValue, { color: colors.foreground }]}>
              {pricingQ.isLoading ? '…' : !issuance ? 'Unavailable' : issuance.priced}
            </Text>
          </View>

          {/*
            What actually leaves the wallet, and the rate that got there.
            
            A USD card is priced in dollars and paid in naira, and until now the naira figure
            appeared for the first time on the statement after the money had gone.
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
          THE FEATURE BANNER, in place of the explainer paragraph.

          The paragraph it replaces was four sentences of grey text doing three jobs at once
          — selling the product, quoting an FX rate and listing a suspension schedule — and
          reading like terms and conditions on the screen where somebody decides to buy. The
          maintenance fee moved to the confirmation modal, which is where a recurring charge
          belongs: next to the button that starts it, not buried above it.
        */}
        {currency === 'USD' ? (
          <View
            style={[
              styles.feature,
              { backgroundColor: `${colors.primary}0D`, borderColor: `${colors.primary}26`, borderRadius: 16 },
            ]}
          >
            <View style={[styles.featureIcon, { backgroundColor: `${colors.primary}1A` }]}>
              <Feather name="globe" size={20} color={colors.primary} />
            </View>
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
            <View style={[styles.featureIcon, { backgroundColor: `${colors.primary}1A` }]}>
              <Feather name="shopping-bag" size={20} color={colors.primary} />
            </View>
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

        {/* Tier 2, when it is actually outstanding — routed, not just stated. */}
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
             * One field opens a prompt; anything more opens the form. The destination differs,
             * so the notice cannot be a single handler that always navigates away.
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
          Waiting on the issuer. Not tappable — there is nothing for the customer to do, and a
          chevron on a row that goes nowhere invites the tapping this notice exists to prevent.
          The screen polls, so this replaces itself.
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
          Refused, or not available. The server's message is preferred over anything written
          here: it is the only text that knows which of the two happened and why.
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
          Still being created — said plainly, so leaving the screen and coming back shows progress
          rather than what looks like a failure. Checked BEFORE the one-per-currency notice, because
          a pending card is not a card you have yet and must not be described as one.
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
                Request {activeIssuance.issuanceId.slice(0, 8)} · Leaving this screen does not cancel it.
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
           * Opens the review sheet; nothing is charged until the PIN is entered inside it. The
           * error is cleared here rather than in the sheet so a failure from a previous attempt
           * is not still on screen behind it.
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
        Review and authorise. The same sheet as the bank transfer, the PulsePay-to-PulsePay
        transfer and every bill flow — one prompt shape for the four digits that move money, so
        a customer can recognise the real one.

        `amount` is the NAIRA figure, because naira is what leaves the wallet. A dollar card
        priced "$3" that debits ₦4,800 must be confirmed against the ₦4,800; the dollar price is
        a row, where it describes what is being bought rather than what is being paid.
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
         * The server's own message, unmodified. It carries the remaining attempts and, on the
         * fourth failure, the 24-hour money-out restriction — so there is no separate
         * `attemptsLeft` to pass, and restating the count locally would risk disagreeing with it.
         */
        error={pinError}
        title={currency === 'USD' ? 'Create your USD card' : 'Create your naira card'}
        confirmLabel="Confirm & Pay"
        amount={priceRows().amountNgn}
        productName={currency === 'USD' ? 'USD virtual card' : 'Naira virtual card'}
        rows={priceRows().rows}
      />

      {/*
        The postcode prompt — one field, in the card flow.

        A modal rather than a screen because it must not lose the customer's place: they came
        here to create a card, and the postcode is a detour, not a destination. `transparent`
        with a dimmed backdrop keeps the card screen visible behind it, which is the difference
        between "one more thing" and "you have been sent somewhere else".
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
              An explicit way out. The postcode is required to create a card but not to use the
              app, and a modal with no dismissal on a screen the customer navigated to
              deliberately is a trap — the notice stays, so nothing is lost by declining.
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
  /*
   * The postcode prompt. Centred rather than bottom-anchored: it is one field with a keyboard
   * about to cover the lower half of the screen, and a bottom sheet would be pushed into the
   * same space the keyboard wants.
   */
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
  /*
   * A miniature card face. Dark on purpose: both network marks are reversed artwork, so this is the
   * background they are designed for, and it doubles as a preview of the card being chosen.
   */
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
  /*
   * `PlusJakartaSans_700Bold` and a tabular feel, because this is the number the customer is
   * deciding on. It was the same weight and size as its own label, which is why the price
   * read as a footnote rather than as the point of the row.
   */
  feeValue: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17, textAlign: 'right' },

  /*
   * The feature banner. 16px internal padding, a soft primary tint and a light border in the
   * same hue, so it reads as a highlight rather than as another content card.
   */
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
export default function CreateCardScreenRoute() {
  return <CreateCardScreen key={useScreenInstance(CARD_SECTION_ROUTES)} />;
}
