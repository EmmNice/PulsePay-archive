/**
 * Broadband — Smile and Spectranet.
 * ─────────────────────────────────────────────────────────────────────────────
 * Services → Broadband → provider → account number → plan → pay.
 *
 * ## Why this is not part of the Data screen
 *
 * `data-plans.tsx` starts from a phone number and DETECTS the network from it. That inference is
 * done by 9PSB, which sells four mobile networks and does not know Smile exists — so there is no
 * number a customer could type that would produce "Smile", and no way for that flow to express what
 * a broadband customer wants.
 *
 * That is not a hypothetical. The vending path for Smile and Spectranet shipped complete and tested
 * and was UNREACHABLE, because the only entry point was a screen whose first move is an inference
 * that can never name a broadband provider. This screen is the entry point that was missing.
 *
 * So the provider is an explicit CHOICE here, and the identifier is an account number or a customer
 * ID — never a phone line. There is no detection step anywhere in this file.
 *
 * ## What it shares with the rest of bills
 *
 * Everything else. The plan list arrives from the server already priced (`GET /api/broadband/plans`),
 * the purchase goes to `POST /api/data/topup` — the same audited route as any data bundle, with its
 * idempotency mutex, PIN step-up, limits, fraud controls and kill switch — and the outcome is read
 * through `describePurchaseOutcome` so "accepted, outcome unknown" never renders as a success. The
 * flow is separate; the money path deliberately is not.
 */

import React, { useMemo, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { api, BILL_REQUEST_TIMEOUT_MS } from '@/lib/api';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';
import { DataBundleSheet, planPricing, type SheetBucket, type SheetPlan } from '@/components/DataBundleSheet';
import { ProviderMark } from '@/components/ProviderMark';
import { isIndeterminateOutcome, pinErrorText } from '@/lib/errors';
import { UnconfirmedDebit } from '@/components/UnconfirmedDebit';
import { PurchaseResult } from '@/components/PurchaseResult';
import { describePinOutcome } from '@/lib/pinOutcome';
import {
  describePurchaseOutcome,
  describeRefundedError,
  shouldCelebrate,
  type PurchaseOutcome,
  type PurchaseResponse,
} from '@/lib/purchaseOutcome';
import { CustomerVerifyBar, type VerifyState } from '@/components/CustomerVerifyBar';
import { isPlausibleBroadbandAccount } from '@workspace/nigeria';
import { useScreenInstance } from '@/hooks/useScreenInstance';

interface ProviderSummary {
  id: string;
  label: string;
  /** Smile and Spectranet name this differently, and the server owns the wording. */
  accountLabel: string;
}

interface BroadbandCatalogue {
  available: boolean;
  reason?: string;
  provider: string | null;
  accountLabel: string | null;
  plans: SheetPlan[];
  buckets: SheetBucket[];
}

function BroadbandScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();

  /*
   * No default provider.
   *
   * The same reasoning as the network picker on the data screen: a pre-selected provider is a
   * cosmetic convenience that becomes a wrong purchase the moment the customer does not notice it.
   * Smile and Spectranet accounts look alike, so a silently-defaulted provider would send money to
   * the wrong network with a plausible-looking account number.
   */
  const [provider, setProvider] = useState<string | null>(null);
  const [account, setAccount] = useState('');
  const [planId, setPlanId] = useState('');
  const [planSheet, setPlanSheet] = useState(false);
  const [checkout, setCheckout] = useState(false);
  const [loading, setLoading] = useState(false);
  const [pinError, setPinError] = useState('');
  /*
   * Form-level failure — insufficient funds, a KYC limit, a bundle withdrawn from sale, a
   * provider outage. Separate from `pinError` because those belong on the keypad and these do
   * not: the PIN was accepted and re-entering it changes nothing. See lib/pinOutcome.ts.
   */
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
  const [unconfirmed, setUnconfirmed] = useState(false);

  const providersQ = useQuery<{ providers: ProviderSummary[] }>({
    queryKey: ['/api/broadband/providers'],
    queryFn: () => api.get<{ providers: ProviderSummary[] }>('/api/broadband/providers'),
  });
  const providers = providersQ.data?.providers ?? [];

  const catalogueQ = useQuery<BroadbandCatalogue>({
    queryKey: ['/api/broadband/plans', provider],
    // Only once a provider is chosen. There is nothing to ask for before that.
    enabled: !!provider,
    queryFn: () =>
      api.get<BroadbandCatalogue>(`/api/broadband/plans?provider=${encodeURIComponent(provider!)}`),
  });

  const plans = catalogueQ.data?.plans ?? [];
  const buckets = catalogueQ.data?.buckets ?? [];
  const chosenPlan = useMemo(() => plans.find((p) => p.planId === planId) ?? null, [plans, planId]);

  const accountLabel =
    catalogueQ.data?.accountLabel ??
    providers.find((p) => p.id === provider)?.accountLabel ??
    'Account number';

  const accountOk = isPlausibleBroadbandAccount(account);

  /*
   * ── WHY THIS SCREEN NOW VERIFIES THE ACCOUNT ────────────────────────────────
   *
   * Every broadband failure reported was the same one, and it was not a bug in the vend: the account
   * number did not exist. VTpass rejected it, the chain refunded correctly, and the customer was
   * shown "Request failed (502)" — which names neither the cause nor the fix. Their money left and
   * came back for a typo.
   *
   * Cable and electricity have asked "whose account is this?" before debiting since the meter
   * verification shipped. Broadband was the one destination that did not, even though a Smile
   * account number is exactly the same hazard: eleven digits, no checksum, unrecoverable if wrong.
   *
   * The server refuses the debit on `not_found` regardless of what this screen does — that is the
   * guarantee. This is the part that lets the customer FIX it, by naming the account holder while
   * they can still change the digits.
   */
  const [verifyState, setVerifyState] = useState<VerifyState['kind']>('idle');
  /**
   * The confirmed account holder, carried onto the checkout sheet.
   *
   * The name is the one fact worth restating at the moment of payment — a customer re-reading eleven
   * digits will read them the same wrong way twice, but they will notice a stranger's name.
   */
  const [accountName, setAccountName] = useState<string | null>(null);

  /*
   * Blocked only on a definite `not_found`, matching the server and the two other bill screens.
   *
   * `unavailable` must not gate the button. VTpass answers "BILLER NOT REACHEABLE AT THIS POINT" for
   * Spectranet in sandbox, and a customer whose ID is perfectly correct would be locked out of a
   * purchase by a lookup that never had an opinion about it.
   */
  const accountRejected = verifyState === 'not_found';
  const canReview = !!provider && accountOk && !!chosenPlan && !accountRejected;

  const chargeAmount = chosenPlan ? planPricing(chosenPlan).payable : 0;

  const chooseProvider = (id: string) => {
    void Haptics.selectionAsync();
    setProvider(id);
    /*
     * Clear the plan when the provider changes. A plan id belongs to ONE provider's catalogue, so
     * carrying it across would send Smile's code to Spectranet — which the server would refuse, but
     * only after the customer had confirmed a purchase.
     */
    setPlanId('');
  };

  /**
   * How this purchase is described to the customer, on the outcome screen and on the
   * unconfirmed-debit screen.
   *
   * Always a real sentence. `describePurchaseOutcome` takes `what` as a required string and
   * splices it into copy the customer reads — handing it `undefined` produced "undefined was
   * delivered successfully", so the fallback names the product rather than omitting it.
   */
  const purchaseDescription = useMemo(() => {
    const providerName = providers.find((p) => p.id === provider)?.label ?? provider ?? 'Broadband';
    const target = account.trim();
    if (!chosenPlan) return `${providerName} broadband${target ? ` for ${target}` : ''}`;
    return `${providerName} ${chosenPlan.headline} · ${chosenPlan.validity}${target ? ` for ${target}` : ''}`;
  }, [providers, provider, chosenPlan, account]);

  const submitPurchase = async (pin?: string, biometricAuthorization?: string) => {
    setPinError('');
    setError('');
    setLoading(true);
    try {
      /*
       * No `amount`. The server prices this from the provider's own catalogue and refuses a planId
       * that is not currently on sale — the same rule the mobile-data route enforces, and for the
       * same reason: a client-supplied price is a client-chosen price.
       */
      const result = await api.post<PurchaseResponse>('/api/data/topup', {
        provider,
        customerId: account.trim(),
        planId,
        ...(pin ? { pin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      // A 9PSB data vend runs ~18s; VTpass is faster. The default read budget is too tight.
      }, { timeoutMs: BILL_REQUEST_TIMEOUT_MS });
      /*
       * The provider's verdict decides the claim, never the 2xx. A vend VTpass has merely
       * ACCEPTED renders as "in progress", because a broadband bundle that is later refunded
       * must not already have been reported as delivered. See lib/purchaseOutcome.ts.
       */
      const purchaseOutcome = describePurchaseOutcome(result, purchaseDescription);
      void queryClient.invalidateQueries({ queryKey: ['transactions'] });
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });
      setCheckout(false);
      setReceiptTx(result as PurchaseResponse);
      setOutcome(purchaseOutcome);
      if (shouldCelebrate(purchaseOutcome)) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
    } catch (e: unknown) {
      /*
       * A transport failure is NOT a failed purchase. The request may have been received and the
       * wallet debited, so this shows the unconfirmed-debit screen rather than an error the customer
       * would read as "nothing happened" and retry.
       */
      if (isIndeterminateOutcome(e)) {
        setCheckout(false);
        setUnconfirmed(true);
        return;
      }
      /*
       * Four codes, each needing different handling — see lib/pinOutcome.ts. `keepPinOpen`
       * distinguishes "the digits were wrong, stay here" from "the PIN was fine and something
       * else refused", and `sendToPinSetup` covers the customer who has never set one. Printing
       * the message into the form for all of them is what made these bills unpayable on the
       * other screens: a mandatory step-up rendered as a validation error with no way to satisfy it.
       */
      /*
       * A refunded bill (409 { refunded: true }) — show it on the clean result screen, not as a
       * form/sheet error behind the PIN keypad. After the indeterminate check, before the PIN one.
       */
      const refunded = describeRefundedError(e, purchaseDescription);
      if (refunded) {
        setCheckout(false);
        setReceiptTx(null);
        setOutcome(refunded);
        return;
      }
      const described = describePinOutcome(e);
      if (described.keepPinOpen) {
        /*
         * `attemptsLeft` is appended to the sentence rather than held as its own state, because
         * `CheckoutSheet` has no prop for it and state nothing renders is state that rots. The
         * count matters enough to show: the account locks for 24 hours after the fourth miss, so
         * a customer who is one attempt away should be told before they spend it.
         *
         * This was written out longhand here and nowhere else, which is why the other four
         * screens were silently dropping the count. It now lives in `pinErrorText` and all five
         * screens call it.
         */
        setPinError(pinErrorText(described));
        if (described.sendToPinSetup) {
          setCheckout(false);
          router.push('/(auth)/pin-setup');
        }
        return;
      }
      setCheckout(false);
      setError(described.message);
    } finally {
      setLoading(false);
    }
  };

  /*
   * The terminal screens. Both are shared components with a fixed contract — they own their own
   * navigation (`router.replace` to transactions or home) precisely so that four purchase screens
   * cannot word the same outcome four different ways.
   */
  if (unconfirmed) {
    return <UnconfirmedDebit what={purchaseDescription} />;
  }
  if (outcome) {
    return <PurchaseResult outcome={outcome} transaction={receiptTx} />;
  }

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back} testID="broadband-close">
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Broadband</Text>
      </View>

      <KeyboardAwareScrollViewCompat
        contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + 32 }]}
      >
        {/* ── Provider ─────────────────────────────────────────────────── */}
        <Text style={[styles.label, { color: colors.mutedForeground }]}>Provider</Text>
        <View style={styles.providerRow}>
          {providers.map((p) => {
            const active = provider === p.id;
            return (
              <TouchableOpacity
                key={p.id}
                testID={`broadband-provider-${p.id}`}
                onPress={() => chooseProvider(p.id)}
                style={[
                  styles.providerChip,
                  {
                    backgroundColor: active ? `${colors.primary}18` : colors.card,
                    borderColor: active ? colors.primary : colors.border,
                    borderRadius: colors.radius,
                  },
                ]}
              >
                {/*
                  `broadband`, not `network`. The kind is only consulted when the id is unknown to
                  the catalogue, so this was harmless while both providers were missing from it —
                  and would have quietly stayed wrong now that they are not.
                */}
                <ProviderMark id={p.id} kind="broadband" size={28} />
                <Text style={[styles.providerLabel, { color: colors.foreground }]}>{p.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>

        {/* ── Account number ───────────────────────────────────────────── */}
        {provider && (
          <>
            <CustomerVerifyBar
              label={accountLabel}
              placeholder={accountLabel}
              value={account}
              onChangeText={setAccount}
              kind="broadband"
              /*
               * The provider alone, not `provider:planId`. `serviceIdFor` only reads the half before
               * the colon, and keying the lookup on the plan as well would re-spend a billable
               * provider call every time the customer changed their mind about the bundle — for an
               * answer that cannot differ.
               */
              productKey={provider}
              /*
               * Spectranet customer IDs contain letters. The digits-only default would send a
               * truncated identifier and then report a correct ID as not found.
               */
              identifier="alphanumeric"
              noun="account"
              onVerified={setAccountName}
              onStateChange={setVerifyState}
            />
            {/*
              The wording names what is on the customer's bill. Spectranet calls it a customer ID and
              Smile an account number, and telling somebody to find the wrong one is how they give up.
            */}
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>
              As it appears on your {providers.find((p) => p.id === provider)?.label} bill.
            </Text>
          </>
        )}

        {/* ── Plan ─────────────────────────────────────────────────────── */}
        {provider && (
          <>
            <Text style={[styles.label, { color: colors.mutedForeground }]}>Bundle</Text>
            {catalogueQ.isPending ? (
              <Text style={[styles.hint, { color: colors.mutedForeground }]}>Loading bundles…</Text>
            ) : catalogueQ.data && !catalogueQ.data.available ? (
              /*
               * The server's own sentence, not a generic error. "We could not load bundles just now"
               * and "broadband is not enabled on this deployment" are different problems, and only
               * one of them is worth the customer retrying.
               */
              <Text style={[styles.hint, { color: colors.mutedForeground }]}>
                {catalogueQ.data.reason ?? 'No bundles available right now.'}
              </Text>
            ) : (
              <TouchableOpacity
                testID="broadband-choose-plan"
                onPress={() => setPlanSheet(true)}
                style={[
                  styles.planPicker,
                  { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius },
                ]}
              >
                <Text style={[styles.planPickerText, { color: chosenPlan ? colors.foreground : colors.mutedForeground }]}>
                  {chosenPlan
                    ? `${chosenPlan.headline} · ${chosenPlan.validity} · ₦${planPricing(chosenPlan).payable.toLocaleString()}`
                    : `Choose a bundle (${plans.length} available)`}
                </Text>
                <Feather name="chevron-down" size={18} color={colors.mutedForeground} />
              </TouchableOpacity>
            )}
          </>
        )}

        {error ? (
          <Text style={[styles.errorText, { color: colors.destructive }]} testID="broadband-error">
            {error}
          </Text>
        ) : null}

        <View style={{ height: 24 }} />
        {/*
          The button states the charge when there is one, and why it is inert when there is not —
          never a bare "Review payment" that gives no reason for being disabled. A commit control
          that refuses without saying what is missing is the most common way a customer concludes
          the screen is broken.
        */}
        <Button
          testID="broadband-review"
          title={
            !provider
              ? 'Choose a provider'
              : !accountOk
                ? `Enter your ${accountLabel.toLowerCase()}`
                : /*
                   * The rejection is named on the button, not just enforced by it. `accountRejected`
                   * is checked BEFORE the "Pay ₦X" branch — putting it after would have left the
                   * button reading "Pay ₦1,000" while refusing to do so, which is the disabled-with-
                   * no-reason state the rest of this screen's copy exists to avoid.
                   */
                  accountRejected
                  ? 'Check your account number'
                  : !chosenPlan
                    ? 'Choose a bundle'
                    : `Pay ₦${chargeAmount.toLocaleString()}`
          }
          onPress={() => setCheckout(true)}
          disabled={!canReview}
        />
      </KeyboardAwareScrollViewCompat>

      <DataBundleSheet
        visible={planSheet}
        onClose={() => setPlanSheet(false)}
        plans={plans}
        buckets={buckets}
        selectedPlanId={planId}
        onSelect={(id) => {
          setPlanId(id);
          setPlanSheet(false);
        }}
      />

      {chosenPlan && (
        <CheckoutSheet
          visible={checkout}
          onClose={() => setCheckout(false)}
          onAuthorize={(pin) => void submitPurchase(pin)}
          onBiometricAuthorized={(grant) => void submitPurchase(undefined, grant)}
          /*
           * `TxnBiometricScope` is a closed union — "transfer" | "card_fund" | "card_reveal" |
           * "card_terminate" — and the server issues grants against those names. An invented
           * scope like "bill.data" is not a nicer label for the same thing; it is a grant the
           * server will not honour, so Face ID would fail on every broadband purchase. "transfer"
           * is what the other three bill screens authorise money-out with.
           */
          biometricScope="transfer"
          title="Confirm broadband"
          amount={chargeAmount}
          productName={`${providers.find((p) => p.id === provider)?.label ?? provider} · ${chosenPlan.headline}`}
          brandId={provider ?? undefined}
          brandKind="network"
          processing={loading}
          error={pinError}
          /*
           * `discountKind` is deliberately NOT passed, exactly as on the data screen.
           *
           * `GET /api/broadband/plans` already applied both the percentage control and any flat
           * per-plan rule, so `planPricing(chosenPlan).payable` IS the charge. Letting the sheet
           * re-derive a discount from the flat rules on top of an already-discounted figure would
           * quote a total below what the server takes — and the sheet's total is the number the
           * customer is agreeing to. The saving is already shown on the bundle tile.
           */
          rows={[
            { label: accountLabel, value: account.trim() },
            /*
             * The account holder, when the provider named one. Conditional rather than a row reading
             * "—": an empty row where a name belongs looks like a failed check, and the lookup being
             * unavailable is not a fact worth putting in front of somebody about to pay.
             */
            ...(accountName ? [{ label: 'Account name', value: accountName }] : []),
            { label: 'Bundle', value: `${chosenPlan.headline} · ${chosenPlan.validity}` },
            { label: 'Amount', value: `₦${chargeAmount.toLocaleString()}`, strong: true },
          ]}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: {
    paddingHorizontal: 20,
    paddingBottom: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  back: { padding: 4 },
  headerTitle: { fontSize: 18, fontWeight: '700' },
  body: { padding: 20, gap: 8 },
  label: { fontSize: 13, fontWeight: '600', marginTop: 12, marginBottom: 6 },
  hint: { fontSize: 12, marginTop: 6 },
  providerRow: { flexDirection: 'row', gap: 12 },
  providerChip: {
    flex: 1,
    borderWidth: 1,
    paddingVertical: 14,
    alignItems: 'center',
    gap: 8,
  },
  providerLabel: { fontSize: 14, fontWeight: '600' },
  planPicker: {
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  planPickerText: { fontSize: 14, flex: 1 },
  errorText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, marginTop: 10 },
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
export default function BroadbandScreenRoute() {
  return <BroadbandScreen key={useScreenInstance('/broadband')} />;
}
