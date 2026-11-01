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

/**
 * Networks from the shared catalogue in `lib/providerBrands.ts`.
 * `id` is the backend enum value and must match server validation; `label` is display text.
 */
const NETWORKS = NETWORK_BRANDS;

const QUICK_AMOUNTS = [100, 200, 500, 1000, 2000, 5000];

function AirtimeScreen() {
  const colors = useColors();
  const { user } = useAuth();

  // Recent-number chips, from the same source as the data screen.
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
   * No default network. For airtime the chip becomes the provider product key directly, so it
   * is detected from the number prefix and left null when the prefix is unknown.
   */
  const queryClient = useQueryClient();
  const [network, setNetwork] = useState<string | null>(null);
  const [useCashback, setUseCashback] = useState(false);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [amount, setAmount] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // The provider's delivery verdict, not just whether the request returned 2xx.
  const [outcome, setOutcome] = useState<PurchaseOutcome | null>(null);
  // The ledger row from the response, so the receipt shows what the server recorded.
  const [receiptTx, setReceiptTx] = useState<PurchaseResponse | null>(null);
  // PIN step. `POST /api/airtime/topup` is behind `requirePinForDebit`, and the PIN travels with the debit.
  const [step, setStep] = useState<'form' | 'pin'>('form');
  const [pinError, setPinError] = useState('');

  /**
   * Set when the debit was sent and no answer came back.
   * The outcome is unknown, so it gets its own screen: "failed" invites a double-debit retry,
   * and "succeeded" could hide a real failure.
   */
  const [unconfirmed, setUnconfirmed] = useState(false);

  /**
   * One idempotency key per purchase intent, reused across attempts (e.g. wrong PIN then right one).
   * Without it the server falls back to an expiring fingerprint of {network, phoneNumber, amount}.
   */
  const [purchaseKey, setPurchaseKey] = useState<string | null>(null);
  /** The order-review sheet, shown between the form and the PIN. */
  const [reviewOpen, setReviewOpen] = useState(false);
  // Recurring purchase opt-in. Off by default and never remembered between visits.

  /*
   * Balance for the review sheet, from the dashboard's `['wallet']` cache. `retry: false`
   * because a missing balance must not hold up a purchase.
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
   * The idempotency key is minted here, when the customer commits to this purchase.
   */
  const handleBuy = () => {
    /*
     * Check validity, not length: `90415728272` is eleven digits but not a Nigerian mobile number.
     * Airtime has no catalogue step, so this is the last check before the debit.
     */
    if (!isCompleteNigerianMsisdn(phoneNumber)) {
      setError('That is not a Nigerian mobile number. It should be 11 digits starting with 0.');
      return;
    }
    if (!network) { setError('Choose the network for this number'); return; }
    const amt = parseFloat(amount);
    if (!amt || amt < 50) { setError('Minimum amount is ₦50'); return; }
    setError('');
    // Clearing the PIN error also clears the attempt count shown with it.
    setPinError('');
    // One key for this intent, minted before anything is sent. See `purchaseKey`.
    setPurchaseKey(`airtime-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
    setReviewOpen(true);
  };

  /**
   * Authorise and buy in one request.
   * Sends either `pin` or `biometricAuthorization` from `PinStepUp`; neither is verified locally,
   * so each real attempt spends one PIN attempt.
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
         * Longer bill budget plus the idempotency key, so a retry replays the receipt. A 9PSB vend
         * can take 45s, which the default read budget would abort.
         */
        { timeoutMs: BILL_REQUEST_TIMEOUT_MS, ...(purchaseKey ? { idempotencyKey: purchaseKey } : {}) },
      );
      // The response body decides what we report: an accepted vend is not a delivered one.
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
       * Create the recurring purchase only if this one did not fail. Non-fatal: a failed
       * subscription shows as a note on the result.
       */
      setReceiptTx(result as PurchaseResponse);
      setOutcome(purchaseOutcome);
    } catch (err: unknown) {
      /*
       * Check for a transport failure before the PIN outcome. The request was sent and the result
       * is unknown, so `describePinOutcome` would give a misleading refund message.
       */
      if (isIndeterminateOutcome(err)) {
        // Refresh history before showing the screen so the customer can check it straight away.
        void queryClient.invalidateQueries({ queryKey: ['transactions'] });
        void queryClient.invalidateQueries({ queryKey: ['wallet'] });
        setStep('form');
        setUnconfirmed(true);
        return;
      }
      /*
       * A refunded bill (409 { refunded: true }) goes to the result screen. Runs after the
       * indeterminate check and before the PIN check, so a wrong PIN keeps the keypad up.
       */
      const refunded = describeRefundedError(err, `₦${amount} ${network} airtime for ${phoneNumber.trim()}`);
      if (refunded) {
        setReceiptTx(null);
        setOutcome(refunded);
        return;
      }
      const outcome = describePinOutcome(err);
      if (outcome.keepPinOpen) {
        // Wrong PIN, or no PIN set yet: keep the keypad up with the reason. The attempt count
        // is part of the message (see pinErrorText); the account locks after four.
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
   * Sent, outcome unknown. Not styled as an error and offers no retry, since the purchase may
   * have succeeded and a retry could debit twice. The ledger holds the truth.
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

  // No full-screen PIN step: the PIN is collected inside CheckoutSheet (components/CheckoutSheet.tsx).
  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      {/* Back chevron left, History right: the standard bill-screen header. */}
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
        Explicit flex, a real bottom inset and `flexGrow: 1` on the content, as in send-internal
        (see lib/__tests__/transferLayout.test.ts). The CTA is inside the scroll view.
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
          Recent numbers first, then the number field, then network tiles. The network is detected
          from the number; the tiles let the customer correct it for a ported number.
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

        {/* Say when the prefix is unrecognised; the customer can still choose a network. */}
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
            Shared amount field. `sanitiseAmountInput` inside `CurrencyInput` reads a pasted
            "₦20,000.00" as 20000.00.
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
          No auto-renew toggle: `POST /api/subscriptions` rejects airtime with KIND_NOT_SCHEDULABLE
          (see SUBSCRIPTION_CREATABLE_KINDS). `AutoRenewKind` in lib/autoRenew.ts makes adding one
          a compile error.
        */}

        <Button title="Continue" onPress={handleBuy} loading={loading} size="lg" />
      </ScrollView>

      {/* Order review between "Continue" and the PIN. Confirming only advances; nothing is sent. */}
      <CheckoutSheet
        visible={reviewOpen}
        onClose={() => { setReviewOpen(false); setPinError(''); }}
        /* Authorised in place: the sheet's PIN mode fires this on the fourth digit. */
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
 * Keyed on `useScreenInstance`, so leaving the route and returning mounts a fresh screen with
 * no leftover state. A remount avoids maintaining a list of fields to reset.
 */
export default function AirtimeScreenRoute() {
  return <AirtimeScreen key={useScreenInstance('/airtime')} />;
}
