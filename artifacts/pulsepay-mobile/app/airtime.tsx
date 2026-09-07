import React, { useMemo, useState } from 'react';
import {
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
import { PhoneBillerBar } from '@/components/PhoneBillerBar';
import { detectNetwork, isCompleteNigerianMsisdn, networkLabel } from '@workspace/nigeria';
import { ProviderMark } from '@/components/ProviderMark';
import { useAuth } from '@/context/AuthContext';
import { recentRecipients, formatNgPhone } from '@/lib/recentRecipients';
import { AutoRenewToggle } from '@/components/AutoRenewToggle';
import { buildAutoRenewPayload, type AutoRenewFrequency } from '@/lib/autoRenew';
import { NETWORK_BRANDS } from '@/lib/providerBrands';
import { UnconfirmedDebit } from '@/components/UnconfirmedDebit';
import { PurchaseResult } from '@/components/PurchaseResult';
import {
  describePurchaseOutcome,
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

export default function AirtimeScreen() {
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
  const [autoRenew, setAutoRenew] = useState(false);
  const [autoRenewFrequency, setAutoRenewFrequency] = useState<AutoRenewFrequency>('monthly');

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
   * Create the recurring subscription behind an auto-renew toggle.
   *
   * Never throws: the purchase it follows has already succeeded, and a failure to set up the
   * repeat must not be reported as a failure to buy. The customer can always set it up from
   * Subscriptions, so the cost of a silent miss here is low and the cost of a false error is
   * a customer who thinks their airtime did not arrive.
   */
  const createAutoRenew = async () => {
    const payload = buildAutoRenewPayload({
      billerKind: 'airtime',
      name: `${network ? networkLabel(network as any) : 'Airtime'} airtime`,
      amount: parseFloat(amount || '0'),
      frequency: autoRenewFrequency,
      params: { network: network ?? '', phoneNumber },
    });
    if (!payload) return;
    try {
      await api.post('/api/subscriptions', payload, { idempotencyKey: newIdempotencyKey() });
      void queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
    } catch {
      // Deliberately silent — see the docblock.
    }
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
      if (autoRenew && shouldCelebrate(purchaseOutcome)) {
        await createAutoRenew();
      }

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
          One bar: the network on the left, the number in the middle, recents behind the
          chevron. This replaced a phone field, a wrapped grid of recent-number pills and
          a four-tile network row — three blocks that between them filled the first
          viewport before a single price was visible, and which asked for the network
          twice (detected from the number, then offered again as tiles).
        */}
        <PhoneBillerBar
          label="Phone number"
          value={phoneNumber}
          onChangeText={handlePhoneChange}
          billerId={network ?? undefined}
          billerLabel={network ? NETWORKS.find((n) => n.id === network)?.label ?? null : null}
          billerKind="network"
          billerOptions={NETWORKS.map((n) => ({ id: n.id, label: n.label }))}
          onSelectBiller={setNetwork}
          recents={[
            ...(myPhone.length === 11 ? [myPhone] : []),
            ...recents.map((r) => r.phone),
          ]}
          onPickContact={(phone) => handlePhoneChange(phone)}
          detected={!!network && !!detectNetwork(phoneNumber)}
        />

        {/*
          Say when we could not tell, rather than leaving a silently unselected row.
          An unrecognised prefix is a real case — a new allocation, or a landline typed
          by mistake — and the customer can still choose.
        */}
        {phoneNumber.length >= 4 && !network && (
          <Text style={[styles.hintText, { color: colors.mutedForeground }]}>
            We could not tell which network this number is on. Please choose it above.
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
          Offered at the moment the customer is buying, which is when they know they want it
          monthly — not later, in a screen they have to go looking for.
        */}
        <AutoRenewToggle
          enabled={autoRenew}
          onToggle={setAutoRenew}
          frequency={autoRenewFrequency}
          onFrequencyChange={setAutoRenewFrequency}
          amount={parseFloat(amount || '0')}
          summary={
            network && phoneNumber
              ? `${networkLabel(network as any)} airtime to ${formatNgPhone(phoneNumber) || phoneNumber}`
              : null
          }
          /* Hidden until there is something to repeat. */
          unavailableReason={
            !network || phoneNumber.replace(/\D/g, '').length !== 11 || !(parseFloat(amount || '0') > 0)
              ? 'incomplete'
              : null
          }
        />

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
  headerAction: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  /* `paddingBottom` comes from the safe-area inset at the call site, not a constant here. */
  content: { paddingHorizontal: 20, paddingTop: 20, gap: 20, flexGrow: 1 },
  sectionLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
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
  networkLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  quickRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  quickBtn: { paddingHorizontal: 14, paddingVertical: 8, borderWidth: 1 },
  quickText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, color: 'red' },
  hintText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17, marginTop: -8 },
  successContainer: { flex: 1, alignItems: 'center', gap: 12, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});
