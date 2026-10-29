import React, { useMemo, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  TextInput,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, newIdempotencyKey, BILL_REQUEST_TIMEOUT_MS } from '@/lib/api';
import { describePinOutcome } from '@/lib/pinOutcome';
import { INDETERMINATE_DEBIT_MESSAGE, isIndeterminateOutcome, pinErrorText } from '@/lib/errors';
import { CurrencyInput } from '@/components/CurrencyInput';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';
import { detectNetwork, isCompleteNigerianMsisdn, networkLabel } from '@workspace/nigeria';
import { ProviderMark } from '@/components/ProviderMark';
import { useAuth } from '@/context/AuthContext';
import { recentRecipients, formatNgPhone } from '@/lib/recentRecipients';
import { NETWORK_BRANDS } from '@/lib/providerBrands';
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

/*
 * `id` is the BACKEND ENUM VALUE and must stay exactly as the server validates
 * it. `label` is what the customer reads.
 *
 * 9mobile rebranded to T2, so the label is "T2" while the id stays "9mobile" —
 * changing the id would fail server-side validation and break every airtime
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

const QUICK_AMOUNTS = [100, 200, 500, 1000, 2000, 5000];

function AirtimeScreen() {
  const colors = useColors();
  const { user } = useAuth();

  /*
   * The same recent-number chips as the data screen, from the same source.
   *
   * Both screens ask for eleven digits and both were asking for the network first. Fixing one
   * and not the other would leave a customer moving between them to relearn the arrangement.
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
  /** "My Number" first, then the recent recipients, each with its own label. */
  const recentNumbers = useMemo(
    () => [
      ...(myPhone.length === 11 ? [{ phone: myPhone, label: 'My Number' }] : []),
      ...recents.map((r) => {
        const net = detectNetwork(r.phone);
        return { phone: r.phone, label: net ? networkLabel(net) : 'Recent' };
      }),
    ],
    [myPhone, recents],
  );
  const [contactNote, setContactNote] = useState<string | null>(null);
  const chooseContact = async () => {
    setContactNote(null);
    const { pickContactPhone } = await import('@/lib/contactPicker');
    const outcome = await pickContactPhone();
    if (outcome.status === 'picked') {
      handlePhoneChange(outcome.contact.phone);
      setContactNote(outcome.contact.name || null);
    } else if (outcome.status === 'denied') {
      setContactNote('Contacts access is off. You can still type the number.');
    } else if (outcome.status === 'unavailable') {
      setContactNote('Contacts are unavailable on this device.');
    }
  };
  const insets = useSafeAreaInsets();
  /*
   * No default network — it used to be `'MTN'`.
   *
   * Airtime is worse than data for this: the chip is the ONLY network signal the server
   * gets (it becomes the provider product key directly), and there is no catalogue
   * lookup to contradict it. A customer who typed a Glo number and did not notice the
   * chip bought MTN airtime. Detected from the prefix as they type instead, and left
   * null when the prefix is unknown so the choice is visibly theirs to make.
   */
  const queryClient = useQueryClient();
  const [network, setNetwork] = useState<string | null>(null);
  const [useCashback, setUseCashback] = useState(false);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [amount, setAmount] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  /*
   * The provider's verdict, not a boolean.
   *
   * A boolean could only say "we got a 2xx", which is what produced a green
   * "Airtime Sent!" for a vend nobody had confirmed.
   */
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
   * The PIN step. This screen had none.
   *
   * `POST /api/airtime/topup` sits behind `requirePinForDebit`, so it refuses any
   * request without a `pin` — and this screen never collected one. The server's
   * refusal ("Your transaction PIN is required.") was rendered in the same red
   * inline slot used for "Enter a valid phone number", so a mandatory security
   * step-up looked like a form validation error with nothing to correct, and
   * buying airtime was simply impossible. Same for data, electricity and cable.
   *
   * Wired the way `send-internal.tsx` does it: a 'pin' step, `PinStepUp` rendered
   * for it, and the PIN travelling WITH the debit so the server verifies it once.
   */
  const [step, setStep] = useState<'form' | 'pin'>('form');
  const [pinError, setPinError] = useState('');

  /**
   * Set when the debit was sent and no answer came back.
   *
   * A customer bought ₦200 of airtime, entered their PIN, and the screen never changed. The
   * purchase had SUCCEEDED — wallet debited, delivered at 9PSB, `completed` in the ledger,
   * 201 returned — but the response was lost, `await api.post(...)` never settled, and
   * neither the success nor the error branch ran. They were left on a keypad that looked
   * idle, with no idea whether their money had gone.
   *
   * There are three outcomes after a debit is sent, not two: succeeded, failed, and unknown.
   * This is the third, and it gets its own screen because reporting it as either of the
   * others is the actual harm — "failed" invites a retry that debits twice, "succeeded"
   * hides a real failure.
   */
  const [unconfirmed, setUnconfirmed] = useState(false);

  /**
   * One idempotency key per purchase INTENT, reused across every attempt at it.
   *
   * Minted when the customer reaches the PIN step and held until the purchase resolves, so a
   * wrong PIN followed by the right one is still one intent. Without a client key the server
   * derives one from a fingerprint of {network, phoneNumber, amount} that expires — so the
   * identical purchase retried after that window is allowed through and debits AGAIN, while
   * the same retry inside the window silently replays the stored receipt. Neither is a
   * property to leave to a TTL when the customer is buying the same amount for the same
   * number twice on purpose.
   */
  const [purchaseKey, setPurchaseKey] = useState<string | null>(null);
  /** The order-review sheet, shown between the form and the PIN. */
  const [reviewOpen, setReviewOpen] = useState(false);
  /*
   * Standing permission to buy this again on a schedule. Off by default and never
   * remembered between visits — a recurring debit has to be chosen deliberately each time it
   * is set up, not inherited from a previous purchase.
   */

  /*
   * The balance, shown as the funding source on the review sheet.
   *
   * Same `['wallet']` key the dashboard uses, so this is served from cache on a warm
   * app and costs nothing extra. `retry: false` — a missing balance hides one line on
   * the sheet and must never hold up a purchase.
   */
  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<{ balance: string }>('/api/wallet'),
    retry: false,
    staleTime: 30_000,
  });

  const handlePhoneChange = (text: string) => {
    const cleaned = text.replace(/\D/g, '').slice(0, 11);
    setPhoneNumber(cleaned);
    const detected = detectNetwork(cleaned);
    if (detected) setNetwork(detected);
  };

  /**
   * Validate locally, then open the review sheet. No debit is sent from here.
   *
   * The review step sits between "Continue" and the PIN deliberately — see
   * components/CheckoutSheet.tsx. The idempotency key is minted here, at the moment
   * the customer commits to THIS purchase, so a retry of it reuses the key.
   */
  const handleBuy = () => {
    /*
     * VALIDITY, not length. `phoneNumber.length < 10` accepted `90415728272` — eleven digits with
     * no leading zero, which is not a Nigerian mobile number at all.
     *
     * This mattered more here than on the data screen. Data would at least have failed at the
     * catalogue lookup before any money moved; airtime has no catalogue step, so this validator
     * was the last thing between a mistyped number and a debit sent to the provider for a line
     * that cannot exist. It would have failed and refunded, but a refund cycle the customer has
     * to notice and understand is a poor substitute for pointing at the missing zero.
     */
    if (!isCompleteNigerianMsisdn(phoneNumber)) {
      setError('That is not a Nigerian mobile number. It should be 11 digits starting with 0.');
      return;
    }
    if (!network) { setError('Choose the network for this number'); return; }
    const amt = parseFloat(amount);
    if (!amt || amt < 50) { setError('Minimum amount is ₦50'); return; }
    setError('');
    // Clearing the PIN error also clears the attempt count, which is now part of that sentence.
    setPinError('');
    // One key for this intent, minted before anything is sent. See `purchaseKey`.
    setPurchaseKey(`airtime-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
    setReviewOpen(true);
  };

  /**
   * Authorise and buy in one request.
   *
   * `pin` and `biometricAuthorization` are the either/or `PinStepUp` provides; the
   * server accepts a device-bound biometric grant in place of the PIN. Neither is
   * verified locally — the PIN goes out with the purchase so one attempt is spent
   * per real attempt.
   */
  const submitPurchase = async (pin?: string, biometricAuthorization?: string) => {
    const amt = parseFloat(amount);
    setPinError('');
    setLoading(true);
    try {
      // Backend: { network (enum), phoneNumber (string), amount (string) }
      const result = await api.post<PurchaseResponse>(
        '/api/airtime/topup',
        {
          network,
          phoneNumber: phoneNumber.trim(),
          amount: String(amt),
          // Only the choice to spend cashback is sent; the server works out the amount and reward.
          ...(useCashback ? { useCashback: true } : {}),
          ...(pin ? { pin } : {}),
          ...(biometricAuthorization ? { biometricAuthorization } : {}),
        },
        /*
         * The longer bill budget, plus the idempotency key so a retry of THIS intent replays the
         * receipt instead of debiting again. A 9PSB vend can take 45s; the default 45s read budget
         * would abort a purchase the server goes on to complete.
         */
        { timeoutMs: BILL_REQUEST_TIMEOUT_MS, ...(purchaseKey ? { idempotencyKey: purchaseKey } : {}) },
      );
      /*
       * The response decides what we claim — not the fact that it was a 2xx.
       *
       * This used to be an unconditional `setSuccess(true)`, so a vend the telco
       * had merely ACCEPTED showed "Airtime Sent!", and one the reconciler later
       * refunded had already been reported as a success.
       */
      const purchaseOutcome = describePurchaseOutcome(
        result as PurchaseResponse,
        `₦${amount} ${network} airtime for ${phoneNumber.trim()}`,
      );
      // The success buzz is itself a claim; only fire it for a confirmed delivery.
      if (shouldCelebrate(purchaseOutcome)) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
      // History is what the customer will check while a pending vend settles.
      void queryClient.invalidateQueries({ queryKey: ['transactions'] });
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });

      /*
       * Set up the recurring purchase, now that this one has actually gone through.
       *
       * AFTER the purchase and only when it was not a failure: creating the subscription
       * first would leave a customer with a monthly commitment for a payment that never
       * happened. Awaited but non-fatal — a failed subscription create must not turn a
       * successful airtime purchase into an error, so it surfaces as a note on the result
       * rather than replacing it.
       */
      setReceiptTx(result as PurchaseResponse);
      setOutcome(purchaseOutcome);
    } catch (err: unknown) {
      /*
       * Checked BEFORE the PIN outcome, because this is not a PIN problem and must not be
       * described as one.
       *
       * A transport failure means the request was sent and we never learned what happened to
       * it. `describePinOutcome` would fall through to its default branch, close the keypad,
       * and tell the customer "if you were debited, the amount is returned automatically" —
       * which is exactly the sentence that would have been false for the purchase that
       * prompted all of this. It had completed.
       */
      if (isIndeterminateOutcome(err)) {
        /*
         * Refresh what we can before showing the screen, so "check your transaction history"
         * is advice the customer can act on immediately rather than in a minute.
         */
        void queryClient.invalidateQueries({ queryKey: ['transactions'] });
        void queryClient.invalidateQueries({ queryKey: ['wallet'] });
        setStep('form');
        setUnconfirmed(true);
        return;
      }
      /*
       * A refunded bill (409 { refunded: true }) — show it on the clean result screen, not as a
       * form error behind the PIN keypad the customer is still looking at. Runs after the
       * indeterminate check and before the PIN one, so a wrong PIN still keeps the keypad up.
       */
      const refunded = describeRefundedError(err, `₦${amount} ${network} airtime for ${phoneNumber.trim()}`);
      if (refunded) {
        setReceiptTx(null);
        setOutcome(refunded);
        return;
      }
      const outcome = describePinOutcome(err);
      if (outcome.keepPinOpen) {
        // Wrong PIN, or no PIN set yet. Keep the keypad up with the reason on it
        // rather than dropping the customer back to a form that says nothing.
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
   * The third outcome: sent, and we do not know.
   *
   * Deliberately NOT styled as an error, and deliberately does not offer "try again". The
   * purchase may well have succeeded — the one that caused this had — so the honest actions
   * are to look at the ledger, which holds the truth, or to leave. Offering a retry here is
   * what turns one debit into two.
   */
  if (unconfirmed) {
    return (
      <UnconfirmedDebit
        what={`\u20a6${amount} ${NETWORKS.find((n) => n.id === network)?.label ?? ''} airtime for ${phoneNumber}`}
      />
    );
  }

  if (outcome) {
    return <PurchaseResult outcome={outcome} transaction={receiptTx} />;
  }

  /*
   * There is NO full-screen PIN step any more.
   *
   * Authorising happens inside the checkout sheet (components/CheckoutSheet.tsx):
   * "Confirm & Pay" switches that sheet into PIN mode and the fourth digit fires the
   * purchase, so the customer never leaves the summary they just confirmed. The old
   * `step === 'pin'` route pushed a near-empty screen that repeated one sentence of
   * the sheet it had just replaced.
   */
  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      {/*
        Back chevron left, History right — the standard bill-screen header. The close
        "X" was replaced with a chevron: this screen is pushed, so going back is what
        the gesture actually does, and History is where a customer checks a top-up
        that is still settling.
      */}
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back} accessibilityLabel="Go back">
          <Feather name="chevron-left" size={24} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Buy Airtime</Text>
        <TouchableOpacity
          onPress={() => router.push('/transactions')}
          accessibilityRole="button"
          accessibilityLabel="Transaction history"
          testID="button-airtime-history"
        >
          <Text style={[styles.headerAction, { color: colors.primary }]}>History</Text>
        </TouchableOpacity>
      </View>

      {/*
        Explicit flex, real bottom inset, and `flexGrow: 1` on the content — the same three-part
        fix send-internal needed, for the same reason. See the long note there, and
        lib/__tests__/transferLayout.test.ts for the rule.

        data-plans, the screen one tap away from this one, was fixed in #325. This one was
        missed because it pins nothing: its CTA is inside the scroll container, so it fell
        outside the pinned-bar list and kept both halves of the defect.
      */}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, 12) + 16 },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {/*
          Laid out like the reference app: recent numbers first (one tap fills the number and the
          network), then the number with "Choose Contact", then the four networks as tiles. The
          network is still detected from the number as it is typed; the tiles let the customer
          correct it, which matters for a ported number.
        */}
        {recentNumbers.length > 0 ? (
          <View style={{ gap: 10 }}>
            <Text style={[styles.smallLabel, { color: colors.foreground }]}>Most Recent</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.mostRecentRow}>
              {recentNumbers.map((r) => {
                const net = detectNetwork(r.phone);
                return (
                  <TouchableOpacity
                    key={r.phone}
                    style={styles.mostRecentItem}
                    onPress={() => handlePhoneChange(r.phone)}
                    accessibilityRole="button"
                    accessibilityLabel={`${r.label}, ${formatNgPhone(r.phone)}`}
                    testID={`airtime-recent-${r.phone}`}
                  >
                    {net ? <ProviderMark id={net} kind="network" size={46} /> : (
                      <View style={[styles.recentBlank, { backgroundColor: colors.card }]}>
                        <Feather name="phone" size={18} color={colors.mutedForeground} />
                      </View>
                    )}
                    <Text style={[styles.recentLabel, { color: colors.foreground }]} numberOfLines={1}>{r.label}</Text>
                    <Text style={[styles.recentNumber, { color: colors.mutedForeground }]} numberOfLines={1}>{r.phone}</Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        ) : null}

        <View style={{ gap: 8 }}>
          <View style={styles.labelRow}>
            <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Phone Number</Text>
            <TouchableOpacity onPress={() => void chooseContact()} hitSlop={8} accessibilityRole="button" testID="airtime-choose-contact">
              <Text style={[styles.contactLink, { color: colors.foreground }]}>Choose Contact</Text>
            </TouchableOpacity>
          </View>
          <TextInput
            value={phoneNumber}
            onChangeText={handlePhoneChange}
            keyboardType="phone-pad"
            maxLength={14}
            placeholder="0801 234 5678"
            placeholderTextColor={colors.mutedForeground}
            style={[styles.phoneInput, { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground }]}
            accessibilityLabel="Phone number"
            testID="airtime-phone"
          />
          {contactNote ? <Text style={[styles.hintText, { color: colors.mutedForeground }]}>{contactNote}</Text> : null}
        </View>

        <View style={{ gap: 10 }}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Choose Network</Text>
          <View style={styles.networkGrid}>
            {NETWORKS.map((n) => {
              const selected = network === n.id;
              return (
                <TouchableOpacity
                  key={n.id}
                  onPress={() => setNetwork(n.id)}
                  style={[
                    styles.networkTile,
                    { backgroundColor: colors.card, borderColor: selected ? colors.primary : colors.border },
                    selected && styles.networkTileSelected,
                  ]}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected }}
                  accessibilityLabel={n.label}
                  testID={`airtime-network-${n.id}`}
                >
                  <ProviderMark id={n.id} kind="network" size={34} />
                  <Text style={[styles.networkLabel, { color: colors.foreground }]}>{n.label.toUpperCase()}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
          {network && detectNetwork(phoneNumber) === network ? (
            <Text style={[styles.hintText, { color: colors.mutedForeground }]}>Network detected from the number. Tap another if it has moved network.</Text>
          ) : null}
        </View>

        {/*
          Say when we could not tell, rather than leaving a silently unselected row.
          An unrecognised prefix is a real case — a new allocation, or a landline typed
          by mistake — and the customer can still choose.
        */}
        {phoneNumber.length >= 4 && !network && (
          <Text style={[styles.hintText, { color: colors.mutedForeground }]}>
            We could not tell which network this number is on. Please choose it below.
          </Text>
        )}

        <View style={{ gap: 8 }}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Amount</Text>
          <View style={styles.quickRow}>
            {QUICK_AMOUNTS.map((a) => (
              <TouchableOpacity
                key={a}
                style={[
                  styles.quickBtn,
                  {
                    borderColor: amount === String(a) ? colors.primary : colors.border,
                    backgroundColor: amount === String(a) ? `${colors.primary}12` : colors.card,
                    borderRadius: 8,
                  },
                ]}
                onPress={() => setAmount(String(a))}
              >
                <Text style={[styles.quickText, { color: amount === String(a) ? colors.primary : colors.foreground }]}>
                  ₦{a.toLocaleString()}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          {/*
            The shared amount field, replacing a hand-rolled one.
            
            What was here: `onChangeText={(t) => setAmount(t.replace(/[^0-9]/g, ''))}` — so the
            field showed a raw `20000` while the auto-renew card immediately below it read
            "₦20,000.00". The same number, two formats, six lines apart.
            
            That `replace` also broke pasting: "₦20,000.00" copied from a message became
            "2000000", multiplying the amount by a hundred. `sanitiseAmountInput` inside
            `CurrencyInput` reads it as 20000.00.
          */}
          <CurrencyInput
            placeholder="Or enter custom amount"
            value={amount}
            onChangeValue={setAmount}
            testID="airtime-amount"
          />
        </View>

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
        {/*
          ── NO AUTO-RENEW TOGGLE HERE, DELIBERATELY ───────────────────────────
          Airtime cannot be scheduled. `POST /api/subscriptions` refuses it with
          KIND_NOT_SCHEDULABLE (see SUBSCRIPTION_CREATABLE_KINDS) because airtime has no expiry
          to protect against — there is no consequence for missing a payment, which is the whole
          point of a standing instruction.

          A toggle WAS offered here. It posted `billerKind: 'airtime'`, took the 400, and
          discarded it in an empty catch — so the customer flipped the switch, paid for the
          top-up, was told nothing, and no subscription was ever created. Removing the control
          is the fix; `AutoRenewKind` in lib/autoRenew.ts now makes re-adding it a compile
          error rather than a promise broken at runtime.
        */}

        <Button title="Continue" onPress={handleBuy} loading={loading} size="lg" />
      </ScrollView>

      {/*
        Order review, between "Continue" and the PIN. Confirming only advances to the
        PIN step — this sheet never sends anything, so dismissing it is free.
      */}
      <CheckoutSheet
        visible={reviewOpen}
        onClose={() => { setReviewOpen(false); setPinError(''); }}
        /*
         * Authorised in place. The sheet switches to its PIN mode, fires this on the
         * fourth digit and shows its own processing state — no navigation, so the
         * customer never leaves the summary they just confirmed.
         */
        onAuthorize={(pin) => void submitPurchase(pin)}
        biometricScope="transfer"
        onBiometricAuthorized={(nonce) => void submitPurchase(undefined, nonce)}
        processing={loading}
        error={pinError}
        amount={parseFloat(amount || '0')}
        productName={`${NETWORKS.find((n) => n.id === network)?.label ?? ''} Airtime`}
        brandId={network ?? undefined}
        brandKind="network"
        discountKind="airtime"
        discountBiller={network ?? undefined}
        onUseCashbackChange={setUseCashback}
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
  smallLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  mostRecentRow: { gap: 18, paddingRight: 8 },
  mostRecentItem: { width: 84, alignItems: 'center', gap: 4 },
  recentBlank: { width: 46, height: 46, borderRadius: 23, alignItems: 'center', justifyContent: 'center' },
  recentLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12, marginTop: 2 },
  recentNumber: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  labelRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  contactLink: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 13 },
  phoneInput: { height: 54, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 17 },
  networkGrid: { flexDirection: 'row', gap: 8 },
  networkTile: { flex: 1, aspectRatio: 1.1, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center', gap: 8 },
  networkTileSelected: { borderWidth: 2 },
  networkLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  headerAction: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  /* `paddingBottom` comes from the safe-area inset at the call site, not a constant here. */
  content: { paddingHorizontal: 20, paddingTop: 20, gap: 20, flexGrow: 1 },
  sectionLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  networkRow: { flexDirection: 'row', gap: 10, flexWrap: 'wrap' },
  // A scrolling strip, so the number of saved lines cannot grow the form downward.
  recentRow: { flexDirection: 'row', gap: 16, paddingVertical: 2, paddingRight: 4 },
  recentItem: { alignItems: 'center', gap: 7, width: 68 },
  recentAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  recentName: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11, textAlign: 'center' },
  networkBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 10, borderWidth: 1.5 },
  networkDot: { width: 10, height: 10, borderRadius: 5 },
  quickRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  quickBtn: { paddingHorizontal: 14, paddingVertical: 8, borderWidth: 1 },
  quickText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, color: 'red' },
  hintText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17, marginTop: -8 },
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
export default function AirtimeScreenRoute() {
  return <AirtimeScreen key={useScreenInstance('/airtime')} />;
}
