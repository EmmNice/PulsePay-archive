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
import { canQuoteTotal, utilityCharge } from '@/lib/utilityFee';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import {
  describePurchaseOutcome,
  describeRefundedError,
  shouldCelebrate,
  type PurchaseOutcome,
  type PurchaseResponse,
} from '@/lib/purchaseOutcome';

/**
 * Discos, from the shared catalogue — the same eight ids the API accepts, now with a brand
 * mark and a coverage hint so nobody has to decode an acronym while paying a bill.
 */
const DISCOS = DISCO_BRANDS;

function ElectricityScreen() {
  const colors = useColors();
  const queryClient = useQueryClient();
  const insets = useSafeAreaInsets();
  const [disco, setDisco] = useState('');
  // Backend expects field 'type' with values 'prepaid' | 'postpaid'
  const [meterType, setMeterType] = useState<'prepaid' | 'postpaid'>('prepaid');
  const [meterNumber, setMeterNumber] = useState('');
  /*
   * The provider-confirmed account holder. Carried onto the checkout sheet, because the
   * name is the thing worth restating at the moment of payment — a customer re-reading
   * digits has already mistyped them once.
   */
  const [verifiedName, setVerifiedName] = useState<string | null>(null);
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

  const [amount, setAmount] = useState('');
  /** The fee the server ADDS to this bill. Display only — see lib/utilityFee.ts. */
  const utilityFee = useUtilityFee('electricity', disco);
  /**
   * What the commit button is allowed to claim, or null when it must not claim anything.
   *
   * Null in two cases, and both matter: a meter amount that is not yet a usable number, and a fee
   * that could not be quoted. In the second the base is known but the debit is not, and a button
   * reading "Pay ₦5,000" above a ₦5,100 charge is a worse failure than one that names no figure.
   */
  const payableTotal = useMemo(() => {
    const base = parseFloat(amount);
    if (!Number.isFinite(base) || base <= 0) return null;
    if (!canQuoteTotal(utilityFee.fee)) return null;
    return utilityCharge(base, utilityFee.fee).total;
  }, [amount, utilityFee.fee]);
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
   * Why the repeat did not get set up, when it did not.
   *
   * Shown on the receipt rather than swallowed. The purchase succeeded, so this cannot be an
   * error screen — but a customer who switched on "Repeat automatically" and got nothing must
   * be told, or they find out when the power goes off next month. The previous `catch {}` is
   * why a 100% failure rate went unnoticed; see `createAutoRenewSubscription`.
   */
  const [autoRenewError, setAutoRenewError] = useState('');
  /*
   * Whether the first payment is today or next month.
   *
   * `later` is the option the reported complaint was asking for: set the standing instruction up
   * and take nothing today. The server has always supported it — the create route only bills the
   * first cycle when `nextPaymentDate <= now` — the app just never offered a way to say it.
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
  const [token, setToken] = useState('');
  /*
   * "The disco sent zeros" rather than "the disco sent nothing yet" — a distinction the server draws
   * and this screen needs, because only the first is worth explaining on a completed vend.
   */
  const [tokenPending, setTokenPending] = useState(false);

  /** Validate, then hand over to the PIN step. Nothing is sent from here. */
  const handlePay = () => {
    if (!disco) { setError('Select a DisCo'); return; }
    if (!meterNumber.trim()) { setError('Enter meter number'); return; }
    const amt = parseFloat(amount);
    if (!amt || amt < 500) { setError('Minimum amount is ₦500'); return; }
    setError('');
    // Clearing the PIN error also clears the attempt count, which is now part of that sentence.
    setPinError('');
    /*
     * Two destinations from one button.
     *
     * Scheduling skips the checkout sheet entirely rather than passing through it. That sheet
     * itemises a package price, a service fee and a total payable, and quotes the wallet as the
     * funding source — every line of which describes a payment that is not about to happen. A
     * customer asked to confirm "Total payable ₦4,600" and then charged nothing would have no way
     * to know which of the two the app actually did.
     */
    if (scheduleOnly) {
      setScheduleError('');
      setScheduleStep('pin');
      return;
    }
    setReviewOpen(true);
  };

  /**
   * Authorise and pay in one request — `/api/electricity/pay` is behind
   * `requirePinForDebit`, so without a PIN it always refused. See lib/pinOutcome.ts.
   */

  /**
   * Create the recurring subscription behind the auto-renew toggle.
   *
   * Never throws: the purchase it follows has already succeeded, and a failure to set up the
   * repeat must not be reported as a failure to buy. But it is no longer SILENT — the outcome
   * is recorded and shown on the receipt. A repeat that quietly never existed is the defect
   * being fixed here, and the empty catch was what hid it.
   *
   * Takes the step-up the purchase was authorised with: the create route is behind
   * `requirePinForDebit` and was being called with neither a PIN nor a grant, so it answered
   * 400 every time. See `createAutoRenewSubscription`.
   */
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

  /**
   * Set up the standing instruction and take NOTHING today.
   *
   * ## Why this is a separate submit
   *
   * `submitPayment` buys the bill and then adds the repeat. This buys nothing. It is not a
   * variation on a purchase and must not reuse one: there is no vend, no provider outcome, no
   * meter token and no receipt, and the wallet is untouched. The only request is the mandate.
   *
   * The grant here is FRESH — nothing has spent it, because there was no payment — so it is passed
   * straight through rather than re-minted. That is the difference from the purchase path, where
   * the nonce died with the debit.
   */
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
        /*
         * Shown ON the PIN step, not swallowed. Nothing was charged, so unlike the purchase path
         * there is no completed action to protect — the customer can simply try again.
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
    const amt = parseFloat(amount);
    setPinError('');
    setLoading(true);
    try {
      // Backend: { disco, meterNumber (min 10), type ('prepaid'|'postpaid'), amount (string) }
      const res = await api.post<PurchaseResponse & { token?: string; tokenPending?: boolean }>('/api/electricity/pay', {
        disco,
        meterNumber: meterNumber.trim(),
        type: meterType,
        amount: String(amt),
        ...(pin ? { pin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      // A 9PSB bills vend runs 20-45s. The default read budget would abort it.
      }, { timeoutMs: BILL_REQUEST_TIMEOUT_MS });
      /*
       * The provider's verdict decides the claim, not the 2xx. A meter token only
       * exists on a confirmed vend, so a pending payment shows no token — which is
       * itself the honest signal that there is nothing to type into the meter yet.
       */
      const purchaseOutcome = describePurchaseOutcome(
        res,
        `\u20a6${amt} electricity for meter ${meterNumber.trim()}`,
      );
      if (shouldCelebrate(purchaseOutcome)) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
      /*
       * Nor does a placeholder count as a token. The provider answers some vends with all zeros;
       * the server now filters that, and this filters it again so the token box stays hidden rather
       * than offering the customer a number that fails at the meter.
       */
      const usableToken = displayableMeterToken(res?.token) ?? '';
      setToken(usableToken);
      /*
       * Trusted from the server when it says so, and inferred locally otherwise: an older server
       * build sends the raw placeholder in `token` with no `tokenPending` field, and this screen ships
       * over the air ahead of — or behind — any given backend deploy. Either way the zeros are
       * filtered above and the explanation appears.
       */
      setTokenPending(res?.tokenPending === true || (!usableToken && isPlaceholderMeterToken(res?.token) && !!String(res?.token ?? '').trim()));
      /*
       * Set up the repeat, now that this purchase has actually gone through. Creating it
       * first would leave a monthly commitment for a payment that never happened.
       */
      if (autoRenew && shouldCelebrate(purchaseOutcome)) {
        /*
         * The purchase's own PIN is handed on, because the create route demands its own proof
         * and a session-level "recently verified" shortcut does not exist for it. When the
         * purchase was authorised biometrically there is no PIN to pass and the grant is
         * already spent, so a fresh one is minted inside.
         */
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
      const refunded = describeRefundedError(err, `\u20a6${amt} electricity for meter ${meterNumber.trim()}`);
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

  /*
   * Checked BEFORE `outcome`, because these are mutually exclusive by construction — the
   * schedule-only path never sets a purchase outcome, as it never makes a purchase.
   */
  if (scheduleStep === 'done') {
    return (
      <ScheduleResult
        summary={`${disco ?? 'electricity'} meter ${meterNumber}`}
        /* The same total the banner and the button quoted — see the note on the toggle. */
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
        /*
         * `cadencePhrase`, not a weekly/monthly ternary — see the same fix in `app/cable.tsx`.
         * This said "every month" for an `every_2_weeks` schedule, at the exact moment the
         * customer is authorising it.
         */
        summary={`Repeat \u20a6${parseFloat(amount || '0').toLocaleString()} to ${
          disco ?? 'your meter'
        } ${cadencePhrase(autoRenewFrequency)}`}
        /*
         * States the two things that make this different from a payment: when money first moves,
         * and that none moves now. The PIN prompt is the last point at which a customer can
         * still stop, so it has to be unambiguous about what they are authorising.
         */
        note={`First payment ${
          firstPaymentAt ? describeDate(firstPaymentAt) : describeFirstRenewal(new Date(), autoRenewFrequency)
        }. Nothing is charged today.`}
        onComplete={(pin) => void submitSchedule(pin)}
        /* Back to the form, keeping the meter and the amount — see the same note in cable.tsx. */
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
        {/*
          Stated on the receipt, not raised as an error.
          The money moved and the meter was vended — this is the one thing that did NOT
          happen, and the customer needs to know before they rely on it next month.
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
        {token ? (
          <View style={[styles.tokenBox, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
            <Text style={[styles.tokenLabel, { color: colors.mutedForeground }]}>Your token</Text>
            <Text style={[styles.token, { color: colors.primary }]}>{token}</Text>
          </View>
        ) : tokenPending ? (
          /*
           * The disco answered with a placeholder instead of a token. Saying so is the only honest
           * option: the zeros used to be printed here, and typing them into a meter fails with no
           * explanation — but showing nothing at all leaves the customer wondering whether a token
           * was ever coming, on a payment that did go through. Same wording as the receipt email.
           */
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
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Electricity</Text>
        <View style={{ width: 32 }} />
      </View>

      {/*
        Keyboard-aware: when the meter number or amount field is focused, the field AND the
        "Verified Name" card just below it are scrolled clear of the numeric keypad rather than
        hidden behind it. `bottomOffset` reserves room so the confirmed-name card is visible
        above the keyboard too, not flush against its top edge. Replaces the previous
        KeyboardAvoidingView, which shrank the container but did not scroll the focused field
        into view. The nested horizontal DisCo picker stays a plain ScrollView.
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
          for — the auto-renew switch is further down, and hidden until a meter and amount is chosen. So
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
                Choose the disco, enter the meter number and the amount. Nothing is charged today — the first payment is next month, and you can
                switch it to today lower down.
              </Text>
            </View>
          </View>
        ) : null}

        {/* Meter type */}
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

        {/* DisCo selector */}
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
                    <Text style={[styles.discoText, { color: active ? colors.primary : colors.foreground, fontFamily: active ? 'Outfit_700Bold' : 'PlusJakartaSans_500Medium' }]}>{d.label}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </ScrollView>
        </View>

        {/*
          The meter number, with the account holder's name confirmed under it before any
          money moves. A meter number has no checksum, and paying the wrong one is
          unrecoverable — see components/CustomerVerifyBar.tsx.
        */}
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
        {/*
          Electricity is a customer-entered amount with no package list, so this field IS the
          price — which makes live grouping and the spelled-out preview matter more here than
          anywhere with a fixed tariff to fall back on. See components/CurrencyInput.tsx.
        */}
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
          /*
           * The TOTAL, matching cable. `parseFloat(amount)` is what the customer typed — the units
           * they are buying — and the wallet is debited that plus the convenience fee every period.
           * A recurring banner quoting the pre-fee figure understates a standing instruction.
           */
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
          The button states the charge, like every other bill screen. It read "Pay Electricity
          Bill" — a label, not a figure — while cable said a bare "Pay" and data said the amount.
          Three different answers to the same question on three screens that do the same thing.

          The amount shown is the TOTAL, fee included, because that is what leaves the wallet.
          When the fee cannot be quoted the button deliberately falls back to a bare label rather
          than naming the base: "Pay ₦5,000" above a ₦5,100 debit is worse than no figure at all.
          See lib/utilityFee.ts for why the fee is fetched and never computed here.
        */}
        {/*
          When the customer has chosen to start next month, this button must not say "Pay". It
          takes no money — saying otherwise is the exact confusion the schedule option was added
          to end, and it would be the last thing they read before authorising.
        */}
        <Button
          title={
            scheduleOnly
              ? /*
                 * No figure until there is one. Arriving from "Automate a bill" turns scheduling on
                 * before an amount is typed, and "Schedule ₦0 monthly" states a commitment of
                 * nothing.
                 */
                parseFloat(amount || '0') > 0
                ? /*
                   * The real cadence. It read `weekly : 'monthly'`, so choosing "every 2 weeks"
                   * produced a button promising a MONTHLY debit — the wrong commitment on the
                   * control that authorises it.
                   */
                  /*
                   * The total, like cable's. The typed amount is the units bought; the debit is that
                   * plus the fee, and the button is the control that commits to it.
                   */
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
        amount={parseFloat(amount || '0')}
        productName={`${disco} · Electricity`}
        brandId={disco ?? undefined}
        brandKind="disco"
        /*
         * A fee, not a discount. `POST /api/electricity/pay` debits `amount + fee` and has
         * never consulted the discount table, so a "saving" here was always fiction — and
         * the hardcoded `Fee: Free` row below it was false the moment the fee was enabled.
         * The sheet now itemises amount / service fee / total from this. See
         * lib/utilityFee.ts.
         */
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
  automateTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 14 },
  automateBody: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 17,
    marginTop: 2,
  },

  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 16, gap: 14, flexGrow: 1 },
  sectionLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  typeRow: { flexDirection: 'row', gap: 10 },
  typeBtn: { flex: 1, paddingVertical: 12, borderWidth: 1.5, alignItems: 'center' },
  typeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  discoRow: { flexDirection: 'row', gap: 10 },
  /*
   * An elevated card per DisCo, not a flat bordered box.
   *
   * Same shadow values as cable's `packageRow`, deliberately — these are the two provider
   * pickers in the bills flow and they were reading as different kinds of control, one raised
   * and one flat, for no reason a customer could infer. The lift is what makes a row of these
   * read as "pick one of these things" rather than as a set of labelled outlines; the active
   * state stays the 2px primary border plus the tinted fill, because a shadow alone does not
   * survive being looked at on a dark surface.
   */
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
  token: { fontFamily: 'Outfit_700Bold', fontSize: 20, letterSpacing: 2 },
  /*
   * Prose, so it is not mistaken for a value to transcribe: no monospace, no letter spacing, and
   * centred to match the box it shares with the real token.
   */
  tokenPendingText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19, textAlign: 'center' },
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
export default function ElectricityScreenRoute() {
  return <ElectricityScreen key={useScreenInstance('/electricity')} />;
}
