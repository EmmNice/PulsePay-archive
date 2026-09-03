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
import { api } from '@/lib/api';
import { describePinOutcome } from '@/lib/pinOutcome';
import { INDETERMINATE_DEBIT_MESSAGE, isTransportFailure } from '@/lib/errors';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { PinStepUp } from '@/components/PinStepUp';
import { CheckoutSheet } from '@/components/CheckoutSheet';
import { detectNetwork } from '@workspace/nigeria';
import { ProviderMark } from '@/components/ProviderMark';
import { useAuth } from '@/context/AuthContext';
import { recentRecipients, formatNgPhone } from '@/lib/recentRecipients';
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
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);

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
    if (!phoneNumber.trim() || phoneNumber.length < 10) { setError('Enter a valid phone number'); return; }
    if (!network) { setError('Choose the network for this number'); return; }
    const amt = parseFloat(amount);
    if (!amt || amt < 50) { setError('Minimum amount is ₦50'); return; }
    setError('');
    setPinError('');
    setAttemptsLeft(null);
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
          ...(pin ? { pin } : {}),
          ...(biometricAuthorization ? { biometricAuthorization } : {}),
        },
        // Carried so a retry of THIS intent replays the receipt instead of debiting again.
        purchaseKey ? { idempotencyKey: purchaseKey } : undefined,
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
      if (isTransportFailure(err)) {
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
    return <PurchaseResult outcome={outcome} />;
  }

  if (step === 'pin') {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background, paddingTop: insets.top + 16 }]}>
        <View style={[styles.header, { paddingTop: 0, borderBottomColor: colors.border }]}>
          {/*
            Back returns to the form with the entered details intact. It does NOT
            submit anything: nothing has been sent at this point, so abandoning the
            PIN step cannot leave a half-finished purchase.
          */}
          <TouchableOpacity onPress={() => { setStep('form'); setPinError(''); }} style={styles.back}>
            <Feather name="arrow-left" size={22} color={colors.foreground} />
          </TouchableOpacity>
          <Text style={[styles.headerTitle, { color: colors.foreground }]}>Confirm purchase</Text>
          <View style={{ width: 32 }} />
        </View>
        <PinStepUp
          summary={`Buy ₦${parseFloat(amount || '0').toLocaleString('en-NG')} ${
            NETWORKS.find((n) => n.id === network)?.label ?? ''
          } airtime for ${phoneNumber}.`}
          onComplete={(pin) => void submitPurchase(pin)}
          biometricScope="transfer"
          onBiometricAuthorized={(nonce) => void submitPurchase(undefined, nonce)}
          error={pinError}
          loading={loading}
          attemptsLeft={attemptsLeft}
        />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Buy Airtime</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        <FormInput
          label="Phone number"
          placeholder="08012345678"
          value={phoneNumber}
          onChangeText={handlePhoneChange}
          keyboardType="phone-pad"
          leftIcon={<Feather name="phone" size={16} color={colors.mutedForeground} />}
        />

        {/* One tap for the numbers a customer actually tops up. */}
        {(myPhone.length === 11 || recents.length > 0) && (
          <View style={styles.recentRow}>
            {myPhone.length === 11 && (
              <TouchableOpacity
                style={[styles.recentChip, { borderColor: colors.border, backgroundColor: colors.card }]}
                onPress={() => handlePhoneChange(myPhone)}
                accessibilityRole="button"
                testID="airtime-my-number"
              >
                <Feather name="user" size={13} color={colors.primary} />
                <Text style={[styles.recentChipText, { color: colors.foreground }]}>My number</Text>
              </TouchableOpacity>
            )}
            {recents.map((r) => (
              <TouchableOpacity
                key={r.phone}
                style={[styles.recentChip, { borderColor: colors.border, backgroundColor: colors.card }]}
                onPress={() => handlePhoneChange(r.phone)}
                accessibilityRole="button"
                testID={`airtime-recent-${r.phone}`}
              >
                <Feather name="clock" size={13} color={colors.mutedForeground} />
                <Text style={[styles.recentChipText, { color: colors.foreground }]}>
                  {formatNgPhone(r.phone)}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        )}
        {/* Network selector */}
        <View style={{ gap: 8 }}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Network</Text>
          <View style={styles.networkRow}>
            {NETWORKS.map((n) => (
              <TouchableOpacity
                key={n.id}
                style={[
                  styles.networkBtn,
                  {
                    borderColor: network === n.id ? n.bg : colors.border,
                    backgroundColor: network === n.id ? `${n.bg}18` : colors.card,
                    borderRadius: colors.radius,
                  },
                ]}
                onPress={() => setNetwork(n.id)}
              >
                <ProviderMark id={n.id} kind="network" size={26} />
                <Text style={[styles.networkLabel, { color: colors.foreground }]}>{n.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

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
          <FormInput
            placeholder="Or enter custom amount"
            value={amount}
            onChangeText={(t) => setAmount(t.replace(/[^0-9]/g, ''))}
            keyboardType="number-pad"
            leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
          />
        </View>

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
        <Button title="Continue" onPress={handleBuy} loading={loading} size="lg" />
      </ScrollView>

      {/*
        Order review, between "Continue" and the PIN. Confirming only advances to the
        PIN step — this sheet never sends anything, so dismissing it is free.
      */}
      <CheckoutSheet
        visible={reviewOpen}
        onClose={() => setReviewOpen(false)}
        onConfirm={() => {
          setReviewOpen(false);
          setStep('pin');
        }}
        amount={parseFloat(amount || '0')}
        productName={`${NETWORKS.find((n) => n.id === network)?.label ?? ''} Airtime`}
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
  recentRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  recentChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    height: 34,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
  },
  recentChipText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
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
