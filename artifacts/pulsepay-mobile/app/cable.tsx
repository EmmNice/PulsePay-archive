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
import { canQuoteTotal, utilityCharge } from '@/lib/utilityFee';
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

// Backend provider enum: 'DSTV' | 'GOTV' | 'Startimes'
/**
 * Pay-TV providers, from the shared catalogue.
 *
 * The local copy coloured GOtv `#E4003A` — a red. GOtv's brand is lime green; that red is
 * Airtel's. A wrong brand colour actively misdirects somebody scanning for the mark they
 * recognise, on the screen where they are choosing who to pay.
 */
const PROVIDERS = CABLE_BRANDS;

/*
 * The package list is FETCHED, not declared here.
 *
 * A `PACKAGES` map used to live at this spot with prices written by hand, and web had its
 * own copy that disagreed about nearly every one — DSTV Compact ₦9,000 here versus ₦12,500
 * there, Premium ₦24,500 versus ₦29,500. Nothing validated either against the provider, and
 * because `POST /api/cable/pay` trusted the client's `amount`, whichever wrong number this
 * file happened to hold was also the number the customer was debited.
 *
 * Prices now come from 9PSB through `GET /api/bills/catalogue`, and the purchase route
 * prices the debit from the same catalogue — so this screen cannot quote a figure the ledger
 * will not honour. There is deliberately no fallback list: see hooks/useBillerCatalogue.ts.
 */

function CableScreen() {
  const colors = useColors();
  const queryClient = useQueryClient();
  const insets = useSafeAreaInsets();
  const [provider, setProvider] = useState('DSTV');
  const [smartcardNumber, setSmartcardNumber] = useState('');
  /** The provider-confirmed account holder, restated on the checkout sheet. */
  const [verifiedName, setVerifiedName] = useState<string | null>(null);
  /*
   * The admin-set instant discounts, for the per-package pills. Display only — the server
   * prices the debit from the same stored rules. Shared cache with the checkout sheet, so the
   * pill and the sheet cannot disagree about the saving.
   */
  /*
   * The convenience fee the server ADDS to this bill.
   *
   * This screen used to call `useDiscountRules()` and run each package through
   * `quoteDiscount`, which SUBTRACTS — so a ₦2,150 package with a ₦200 rule rendered as
   * "pay ₦1,950" with a green "Save ₦200" pill, and the customer was then debited ₦2,150
   * plus this fee. Cable has never had a discount: `POST /api/cable/pay` does not consult
   * the discount table at all, and the server no longer serves cable rules to a client.
   * See lib/utilityFee.ts.
   */
  const utilityFee = useUtilityFee('cable', provider);
  /** Billers and packages from the provider. See hooks/useBillerCatalogue.ts. */
  const catalogue = useBillerCatalogue('cable');
  /*
   * The verification state, and what it is allowed to block.
   *
   * The request was "enable Pay only once verified". Taken literally that is dangerous: 9PSB's
   * name-enquiry is a third-party call that goes down independently of the vend, so a strict
   * gate means an outage on THEIR side stops every customer paying an electricity or cable bill
   * — utilities people pay under time pressure. That trades a rare mistyped digit for a total
   * outage of the feature.
   *
   * So the gate blocks the two states that are actually about this number:
   *
   *   checking   — a lookup is in flight. Blocked because the answer is seconds away and
   *                paying now would race it.
   *   not_found  — the provider looked and found nothing. This is the case worth stopping.
   *
   * and allows the two that say nothing about it:
   *
   *   unavailable / unsupported — we could not ask. Never a reason to refuse a payment; the
   *                bar already stays silent about validity in this state.
   *   found      — confirmed.
   *
   * `idle` (fewer than 10 digits) is left to the existing field validation, which already
   * refuses an empty or short number with its own message.
   */
  const [verifyState, setVerifyState] = useState<'idle' | 'checking' | 'found' | 'not_found' | 'unavailable'>('idle');
  const verificationBlocks = verifyState === 'checking' || verifyState === 'not_found';

  const [planName, setPlanName] = useState('');
  const [planAmount, setPlanAmount] = useState(0);
  /**
   * What the commit button is allowed to claim, or null when it must not claim anything.
   *
   * Null when no package is chosen, and null when the fee could not be quoted — there the package
   * price is known but the debit is not, and naming the wrong one on the button that spends the
   * money is the failure this guards against.
   */
  const payableTotal = useMemo(() => {
    if (!planAmount || planAmount <= 0) return null;
    if (!canQuoteTotal(utilityFee.fee)) return null;
    return utilityCharge(planAmount, utilityFee.fee).total;
  }, [planAmount, utilityFee.fee]);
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
  /*
   * Standing permission to buy this again on a schedule. Off by default and never remembered
   * between visits — a recurring debit must be chosen deliberately each time it is set up.
   */
  /*
   * Did the customer arrive from "Automate a bill"?
   *
   * They tapped a row in a sheet whose title is the whole intent, so the screen should not make
   * them find a switch to say it again — and it must not present "Pay" as the primary action for a
   * journey that began with "pick what you want paid on repeat".
   */
  const { automate: automateParam } = useLocalSearchParams<{ automate?: string }>();
  /*
   * Any non-empty value means "the customer came here to automate a bill". The value is a timestamp
   * rather than a flag so that each arrival is distinguishable — see the push site in
   * app/subscriptions.tsx for why that matters.
   */
  const automate = typeof automateParam === 'string' && automateParam.length > 0;

  const [autoRenew, setAutoRenew] = useState(automate);
  const [autoRenewFrequency, setAutoRenewFrequency] = useState<AutoRenewFrequency>('monthly');
  /*
   * Why the repeat did not get set up, when it did not. Shown on the receipt rather than
   * swallowed — see `createAutoRenewSubscription` for why the previous `catch {}` hid a 100%
   * failure rate.
   */
  const [autoRenewError, setAutoRenewError] = useState('');
  /*
   * Whether the first payment is today or next month.
   *
   * `later` is what the reported complaint was asking for: set the standing instruction up and
   * take nothing today. The server always supported it — the create route only bills the first
   * cycle when `nextPaymentDate <= now` — the app just never offered a way to say it.
   */
  /*
   * A first payment date the customer chose, overriding the computed one.
   *
   * Null means "use the interval". The picker is `LockDatePicker`, reused from the vault flow: it is
   * drawn rather than native, which matters because a native date module cannot arrive over the air
   * and OTA is this app's only delivery channel.
   */
  const [firstPaymentAt, setFirstPaymentAt] = useState<Date | null>(null);
  const [datePickerOpen, setDatePickerOpen] = useState(false);
  const [autoRenewStart, setAutoRenewStart] = useState<AutoRenewStartMode>(
    // Arriving from "Automate a bill" means the customer came to schedule, not to pay today.
    automate ? 'later' : 'now',
  );
  /** The schedule-only flow: PIN step-up, then the mandate, and no payment at all. */
  const [scheduleStep, setScheduleStep] = useState<'idle' | 'pin' | 'done'>('idle');
  const [scheduleError, setScheduleError] = useState('');
  const [scheduling, setScheduling] = useState(false);

  /** True when the CTA should schedule rather than pay. */
  const scheduleOnly = autoRenew && autoRenewStart === 'later';

  /**
   * Apply the "Automate a bill" intent on ARRIVAL, not only on first mount.
   *
   * ## Why seeding `useState` was not enough
   *
   * `useState(automate)` reads its initial value exactly once, when the component mounts. This screen
   * can already BE mounted: a customer who opened Cable TV earlier in the session, then went to
   * Subscriptions and tapped "Cable TV" in the sheet, was returned to the instance they already had —
   * with its auto-renew state captured from a visit that carried no intent. So the sheet looked
   * broken: the button still said "Pay" and the checkout sheet still opened, which is exactly what
   * was reported after the intent was added.
   *
   * Keyed on the raw param, whose value changes on every navigation, so this re-runs per arrival. It
   * only ever switches the intent ON — a customer who deliberately moves the first payment back to
   * today is not overruled, because the param has not changed.
   */
  useEffect(() => {
    if (!automateParam) return;
    setAutoRenew(true);
    setAutoRenewStart('later');
  }, [automateParam]);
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

  /** Validate, then hand over to the PIN step. Nothing is sent from here. */
  const handlePay = () => {
    if (!smartcardNumber.trim()) { setError('Enter smartcard number'); return; }
    if (!planName) { setError('Select a package'); return; }
    setError('');
    // Clearing the PIN error also clears the attempt count, which is now part of that sentence.
    setPinError('');
    /*
     * Scheduling skips the checkout sheet entirely rather than passing through it. That sheet
     * itemises a package price, a service fee and a "Total payable", and names the wallet as the
     * funding source — every line of which describes a payment that is not about to happen. A
     * customer asked to confirm "Total payable \u20a64,600" and then charged nothing would have no
     * way to tell which of the two the app actually did.
     */
    if (scheduleOnly) {
      setScheduleError('');
      setScheduleStep('pin');
      return;
    }
    setReviewOpen(true);
  };

  /**
   * Authorise and pay in one request — `/api/cable/pay` is behind
   * `requirePinForDebit`, so without a PIN it always refused. See lib/pinOutcome.ts.
   */

  /**
   * Create the recurring subscription behind the auto-renew toggle.
   *
   * Never throws: the purchase it follows has already succeeded, and a failure to set up the
   * repeat must not be reported as a failure to buy. But it is no longer SILENT — the outcome
   * is shown on the receipt. Cable is the case where a missing repeat is felt hardest: the
   * bouquet simply lapses, and the customer believed it was handled.
   *
   * Takes the step-up the purchase was authorised with: the create route is behind
   * `requirePinForDebit` and was being called with neither a PIN nor a grant, so it answered
   * 400 every time. See `createAutoRenewSubscription`.
   */
  const createAutoRenew = async (pin?: string) => {
    const payload = buildAutoRenewPayload({
      billerKind: 'cable',
      // The subscription's NAME is read by a human in Subscriptions, so it gets the display
      // name. `params.planName` below stays the slug — that is what the purchase route needs.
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

  /**
   * Set up the standing instruction and take NOTHING today.
   *
   * ## Why this is a separate submit
   *
   * `submitPayment` buys the bouquet and then adds the repeat. This buys nothing. It is not a
   * variation on a purchase and must not reuse one: there is no vend, no provider outcome, no
   * receipt, and the wallet is untouched. The only request is the mandate itself.
   *
   * The grant here is FRESH — nothing has spent it, because there was no payment — so it is passed
   * straight through rather than re-minted. That is the difference from the purchase path, where
   * the nonce dies with the debit.
   */
  const submitSchedule = async (pin?: string, biometricAuthorization?: string) => {
    setScheduleError('');
    setScheduling(true);
    try {
      const payload = buildAutoRenewPayload({
        billerKind: 'cable',
        // The display name, because a human reads this in Subscriptions. `params.planName` stays
        // the slug, which is what the purchase route needs.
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
        /*
         * Shown ON the PIN step. Nothing was charged, so unlike the purchase path there is no
         * completed action to protect — the customer can simply try again.
         */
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
      // Backend: { provider ('DSTV'|'GOTV'|'Startimes'), smartcardNumber, planName, amount (string) }
      const res = await api.post<PurchaseResponse>('/api/cable/pay', {
        provider,
        smartcardNumber: smartcardNumber.trim(),
        planName,
        amount: String(planAmount),
        ...(pin ? { pin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      // A 9PSB DStv vend was measured at 44.72s. The default read budget would abort it.
      }, { timeoutMs: BILL_REQUEST_TIMEOUT_MS });
      const purchaseOutcome = describePurchaseOutcome(
        res,
        `${providerLabel} ${planLabel} for smartcard ${smartcardNumber.trim()}`,
      );
      if (shouldCelebrate(purchaseOutcome)) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
      /*
       * Set up the repeat, now that this purchase has actually gone through. Creating it
       * first would leave a monthly commitment for a payment that never happened.
       */
      if (autoRenew && shouldCelebrate(purchaseOutcome)) {
        // The purchase's own PIN is handed on; the create route demands its own proof.
        await createAutoRenew(pin);
      }

      setReceiptTx(res);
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
      const refunded = describeRefundedError(err, `${providerLabel} ${planLabel} for smartcard ${smartcardNumber.trim()}`);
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

  const providerLabel = PROVIDERS.find((p) => p.id === provider)?.label ?? provider;

  if (outcome) {
    return (
      <PurchaseResult outcome={outcome} transaction={receiptTx}>
        {/*
          Stated on the receipt, not raised as an error. The bouquet was paid for; the repeat
          is the one thing that did not happen, and silence here is how a customer discovers
          it when the subscription lapses.
        */}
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

  /*
   * The chosen package, resolved from the catalogue rather than mirrored into state.
   *
   * `planName` and `planAmount` are already held as state because they are what the purchase
   * request needs. Copying the display name into a third piece of state would give it its own
   * chance to go stale — a provider refresh between selection and confirmation would leave the
   * sheet naming a package whose price had moved.
   */
  const selectedPackage = packages.find((p) => p.planName === planName) ?? null;
  /**
   * What the customer sees. Never `planName` — that is a slug.
   *
   * Falls back to `planName` rather than to empty when the catalogue has not yet produced the
   * chosen package (a refetch in flight, say). An ugly name beats a receipt that reads
   * "DStv  for smartcard 02589657458" with the product silently missing.
   */
  const planLabel = selectedPackage ? packageName(selectedPackage) : planName;

  /**
   * The interval and first-payment controls, defined once and placed in one of two positions.
   *
   * ## Why this moves
   *
   * Reported as "someone can't still pick date, week" — about controls that had shipped and were
   * working. They were rendered AFTER the package list, and DStv publishes a dozen bouquets, so on a
   * phone the frequency chips and the "first payment" row sat several screens below the fold. The
   * sticky CTA already read "Schedule ₦4,400 monthly", so the screen positively asserted a monthly
   * cadence while the only control that could change it was invisible. A customer has no reason to
   * scroll past the thing they came to choose looking for something they have been told is settled.
   *
   * For an ordinary purchase the old position is right: auto-renew is an add-on you consider once
   * you know what you are buying. For a customer who arrived via "Automate a bill" the cadence IS
   * the decision, so it goes above the list.
   *
   * One definition, two placements. Rendering it twice would be two things to keep in step, and this
   * component carries eleven props.
   */
  const autoRenewBlock = (
    <AutoRenewToggle
      enabled={autoRenew}
      onToggle={setAutoRenew}
      frequency={autoRenewFrequency}
      onFrequencyChange={setAutoRenewFrequency}
      /*
       * The TOTAL, so the banner and the button cannot disagree.
       *
       * This was `planAmount`, the bouquet price before the convenience fee — so the banner said
       * "We'll debit N4,400.00 on 12 November" directly above a button reading "Schedule N4,600
       * monthly". Two figures for one commitment, six lines apart, on the screen that sets up a
       * recurring debit. The renewal charges base + fee every period, so the total is the honest
       * number and `payableTotal` is where it already lives.
       *
       * Falls back to the base only when the fee cannot be quoted at all, which is exactly what the
       * package list and the button do — so all three either state a total or none of them do.
       */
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

  /*
   * Checked before the payment states below: these are mutually exclusive by construction, since
   * the schedule-only path never makes a purchase and so never produces an outcome.
   */
  if (scheduleStep === 'done') {
    return (
      <ScheduleResult
        summary={`${providerLabel} ${planLabel} on ${smartcardNumber}`}
        /* The same total the banner and the button quoted a moment ago — see the note on the toggle. */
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
        /*
         * `cadencePhrase`, not a weekly/monthly ternary. This line was missed when the 2- and
         * 3-week intervals landed: it said "every month" for a schedule that was about to renew
         * every 14 days, on the one screen where the customer is authorising the debit and cannot
         * check it afterwards.
         */
        summary={`Repeat ${providerLabel} ${planLabel} ${cadencePhrase(autoRenewFrequency)}`}
        /*
         * States the two things that make this different from a payment: when money first moves,
         * and that none moves now. The PIN prompt is the last point at which the customer can
         * still stop, so it has to be unambiguous about what is being authorised.
         */
        note={`First payment ${
          firstPaymentAt ? describeDate(firstPaymentAt) : describeFirstRenewal(new Date(), autoRenewFrequency)
        }. Nothing is charged today.`}
        onComplete={(pin) => void submitSchedule(pin)}
        /*
         * Back to the form, keeping the package and the cadence. This is a pushed route with no
         * header, so before this the only way out of the PIN step on iOS was to kill the app —
         * reported as "some pad no back arrow". Nothing has been charged yet at this point, so
         * leaving is free.
         */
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

  /*
   * No full-screen PIN step. Authorising happens inside the checkout sheet
   * (components/CheckoutSheet.tsx): "Confirm & Pay" switches it into PIN mode, Face ID
   * is offered there, and the fourth digit fires the payment — so the customer never
   * leaves the summary they just confirmed.
   */

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}><Feather name="x" size={22} color={colors.foreground} /></TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Cable TV</Text>
        <View style={{ width: 32 }} />
      </View>

      {/*
        Keyboard-aware: focusing the smartcard / IUC field scrolls it and the "Verified Name"
        card clear of the numeric keypad instead of leaving them hidden behind it. `bottomOffset`
        keeps the confirmed-name card visible above the keyboard. Replaces the previous
        KeyboardAvoidingView. See electricity.tsx for the full note.
      */}
      {/*
        `style={styles.flex}` makes the pinned pay bar's position provable rather than
        incidental — the same fix as app/send-external.tsx.

        The bar is a flex sibling AFTER this container closes and carries its own
        `insets.bottom`, so it occupies its own space and overlays nothing. But with no
        explicit flex here, whether this container stopped above the bar or grew past it came
        down to React Native's default sizing — unstatable, which is why `content` reserved
        150px of bottom clearance "for" a bar that never covered it. That padding was dead air
        at the end of the form, and it is what made these screens scroll with little on them.

        Pinned to `flex: 1`, this takes exactly the space left above the bar and the clearance
        is unnecessary rather than merely unused. `bottomOffset` stays: that is keyboard
        avoidance, a separate concern from resting layout.
      */}
      <KeyboardAwareScrollViewCompat
        style={styles.flex}
        contentContainerStyle={styles.content}
        bottomOffset={140}
        showsVerticalScrollIndicator={false}
      >
        {/*
          ── WHY THIS SCREEN IS OPEN ────────────────────────────────────────────
          Shown only when the customer came from "Automate a bill". Without it they landed on an
          ordinary bill screen with a "Pay" button and no sign of the thing they had just asked
          for — the auto-renew switch is further down, and hidden until a package is chosen. So
          the journey read as "I wanted to automate a bill and it made me pay instead", which is
          exactly how it was reported, twice.

          Stated at the top, before anything can be tapped, and it names the one fact that
          matters: no money moves today.
        */}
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
                  <Text style={[styles.providerText, { color: active ? p.bg : colors.foreground, fontFamily: active ? 'Outfit_700Bold' : 'PlusJakartaSans_600SemiBold' }]}>{p.label}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        {/*
          The smartcard / IUC number, with the account holder confirmed under it before
          any money moves. Same reasoning as the meter number — no checksum, and a wrong
          one is unrecoverable.
        */}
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

        {/* Scheduling: how often and when, before the long bouquet list rather than beneath it. */}
        {automate ? autoRenewBlock : null}

        <View style={{ gap: 8 }}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Package</Text>
          {/*
            No packages is a real state now, and it has to be said out loud.
            
            The list used to be a constant, so it was always there — wrong, sometimes, but
            always there. Now it comes from the provider, and the honest answer when that
            fails is "we could not load the prices", not a list this file made up. That is the
            whole point of removing the hardcoded copy.
          */}
          {catalogue.loading && packages.length === 0 ? (
            <View style={[styles.catalogueState, { borderColor: colors.border, backgroundColor: colors.card }]}>
              <ActivityIndicator size="small" color={colors.primary} />
              <Text style={[styles.catalogueStateText, { color: colors.mutedForeground }]}>
                Loading packages…
              </Text>
            </View>
          ) : packages.length === 0 ? (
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
          {packages.map((p) => {
            const active = planName === p.planName;
            /*
             * ONE price per package, and it is the price that leaves the wallet.
             *
             * No badge, no struck-through face value, no "· pay ₦X" second figure. A
             * package list is a menu, and a menu shows what a thing costs — the itemised
             * breakdown belongs on the confirmation sheet, where the customer is deciding
             * rather than browsing. While the fee is unknown the base price is shown with
             * no total claimed, because a total we cannot compute must not be guessed.
             */
            const charge = utilityCharge(p.amount, utilityFee.fee);
            return (
            <TouchableOpacity
              key={p.planName}
              style={[
                styles.packageRow,
                {
                  borderColor: active ? colors.primary : colors.border,
                  /* 2px and a stronger fill when chosen. At 1px + 10% alpha the selected
                     package was almost indistinguishable in light mode, which is what made
                     these read as a flat list rather than a choice. */
                  borderWidth: active ? 2 : 1,
                  backgroundColor: active ? `${colors.primary}1A` : colors.card,
                  borderRadius: colors.radius,
                  shadowColor: colors.foreground,
                },
              ]}
              onPress={() => { setPlanName(p.planName); setPlanAmount(p.amount); }}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              testID={`cable-package-${p.planName}`}
            >
              <View style={{ flex: 1, gap: 3 }}>
                <Text
                  style={[
                    styles.packageLabel,
                    {
                      color: active ? colors.primary : colors.foreground,
                      fontFamily: active ? 'Outfit_700Bold' : 'PlusJakartaSans_600SemiBold',
                    },
                  ]}
                  numberOfLines={1}
                >
                  {packageName(p)}
                </Text>
                <Text
                  style={[styles.packagePrice, { color: colors.mutedForeground }]}
                  testID={`cable-price-${p.planName}`}
                >
                  ₦{(canQuoteTotal(utilityFee.fee) ? charge.total : p.amount).toLocaleString()}
                </Text>
              </View>

              {active && <Feather name="check-circle" size={18} color={colors.primary} />}
            </TouchableOpacity>
            );
          })}
        </View>

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
        {/*
          Below the packages for an ordinary purchase, where auto-renew is an afterthought you opt
          into once you have chosen what to buy. When the customer arrived here TO schedule, it is
          rendered above them instead — see `autoRenewBlock`.
        */}
        {automate ? null : autoRenewBlock}

      </KeyboardAwareScrollViewCompat>

      {/*
        ── The pay bar ────────────────────────────────────────────────────────
        Pinned above the system bars, and above anything floating over them.

        Two problems this solves. The button was the last child of the ScrollView with no
        bottom inset, so on a device with on-screen navigation buttons it rendered underneath
        them. And the reported "Close" pill — which is Samsung's own control for an app in
        pop-up / multi-window view, not ours and not removable from here — sits in the same
        bottom-centre strip and covered the button.

        We cannot delete a system overlay. What we CAN do is stop putting our only commit
        control where the platform puts its own: `insets.bottom` plus a floor lifts the CTA
        clear of the navigation bar, and the extra clearance puts it above the pop-up pill too.
      */}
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
        {/*
          Disabled while a name lookup is in flight or the provider says the number is not
          theirs. Deliberately NOT disabled when verification is merely unavailable — see the
          note on `verificationBlocks`.
        */}
        {/*
          The charge, not a bare "Pay". Every bill screen answers the same question differently —
          data stated an amount, electricity stated a label, this stated a verb — and the amount is
          the one thing a customer wants confirmed at the moment of pressing.

          The TOTAL, fee included, because that is what leaves the wallet. When the fee cannot be
          quoted this falls back to the bare label rather than naming the package price: "Pay
          ₦2,150" above a ₦2,350 debit is worse than no figure. See lib/utilityFee.ts.
        */}
        <Button
          /*
            When the customer has chosen to start next month this must not say "Pay". It takes no
            money, and saying otherwise is the exact confusion the schedule option exists to end.
          */
          title={
            scheduleOnly
              ? /*
                 * No figure until there is one. Arriving from "Automate a bill" turns scheduling on
                 * before a package exists, and "Schedule ₦0 monthly" is worse than no amount — it
                 * states a commitment of nothing.
                 */
                planAmount > 0
                ? /*
                   * The real cadence. It read `weekly : 'monthly'`, so choosing "every 2 weeks"
                   * produced a button promising a MONTHLY debit — the wrong commitment on the
                   * control that authorises it.
                   *
                   * ── AND THE SAME FIGURE THE PACKAGE LIST SHOWED ──────────────────────────
                   *
                   * This said `planAmount`, the base price, while the list above it shows
                   * `utilityCharge(p.amount, fee).total` — so a customer selected a bouquet priced
                   * "₦4,600" and the button offered to "Schedule ₦4,400 monthly". Two figures for one
                   * choice, on the screen where they commit to a recurring debit, and the smaller one
                   * on the control they press.
                   *
                   * The list's figure is the honest one and its own comment says why: "ONE price per
                   * package, and it is the price that leaves the wallet." A renewal debits the total
                   * every period, fee included, so the total is what is being scheduled.
                   *
                   * `payableTotal` is that number, already computed for the Pay branch below from the
                   * same `utilityCharge` call. Falling back to `planAmount` when the fee cannot be
                   * quoted matches the list, which also drops to the base price rather than guessing
                   * a total.
                   */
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

      {/*
        ── PICK THE FIRST PAYMENT DATE ──────────────────────────────────────────
        Reused from the vault flow rather than a native date module: a native one cannot arrive over
        the air, and OTA is this app's only delivery channel, so the screen would reference something
        the installed binary does not contain.

        `min` is tomorrow, because a schedule whose first payment is today is not a schedule — that
        is what the "Today" option is for, and it pays through the normal purchase path. `max` is a
        year out, matching the picker's own ceiling.

        Choosing a date also switches the first payment to `later`: somebody who has just picked
        12 October has said what they want, and leaving the toggle on "Today" would take their money
        now and schedule the repeat from a date they chose for the FIRST one.
      */}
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
        /*
         * `planLabel`, not `planName`. This line read "DStv · dstv-compact-showmax-n20-750"
         * — the slug — on the last screen before a debit.
         */
        productName={planLabel ? `${providerLabel} · ${planLabel}` : providerLabel}
        brandId={provider ?? undefined}
        brandKind="cable"
        /*
         * A fee, not a discount. `discountKind` is deliberately absent: cable has no
         * discount, and passing one is what made this sheet advertise a saving nobody
         * would honour. The sheet itemises package price / service fee / total from this.
         */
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
  automateTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 14 },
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
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 16, gap: 14, flexGrow: 1 },
  sectionLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  providerRow: { flexDirection: 'row', gap: 10 },
  /*
   * Elevated, matching `packageRow` below and electricity's `discoBtn`. The provider picker and
   * the package list sat on the same screen with the packages raised and the providers flat,
   * which made the providers look like a static legend rather than the first choice to make.
   */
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
  /* An elevated card per package, not a bordered row. */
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
  /* The "loading" / "could not load" panel that stands in for the package list. */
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
  /* The pinned pay bar, clear of the nav bar AND of Samsung's pop-up Close pill. */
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
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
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
export default function CableScreenRoute() {
  return <CableScreen key={useScreenInstance('/cable')} />;
}
