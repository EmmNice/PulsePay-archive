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

  const [provider, setProvider] = useState<string | null>(null);
  const [account, setAccount] = useState('');
  const [planId, setPlanId] = useState('');
  const [planSheet, setPlanSheet] = useState(false);
  const [checkout, setCheckout] = useState(false);
  const [loading, setLoading] = useState(false);
  const [pinError, setPinError] = useState('');
  const [error, setError] = useState('');
  const [outcome, setOutcome] = useState<PurchaseOutcome | null>(null);
  const [receiptTx, setReceiptTx] = useState<PurchaseResponse | null>(null);
  const [unconfirmed, setUnconfirmed] = useState(false);

  const providersQ = useQuery<{ providers: ProviderSummary[] }>({
    queryKey: ['/api/broadband/providers'],
    queryFn: () => api.get<{ providers: ProviderSummary[] }>('/api/broadband/providers'),
  });
  const providers = providersQ.data?.providers ?? [];

  const catalogueQ = useQuery<BroadbandCatalogue>({
    queryKey: ['/api/broadband/plans', provider],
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

  const [verifyState, setVerifyState] = useState<VerifyState['kind']>('idle');
  const [accountName, setAccountName] = useState<string | null>(null);

  const accountRejected = verifyState === 'not_found';
  const canReview = !!provider && accountOk && !!chosenPlan && !accountRejected;

  const chargeAmount = chosenPlan ? planPricing(chosenPlan).payable : 0;

  const chooseProvider = (id: string) => {
    void Haptics.selectionAsync();
    setProvider(id);
    setPlanId('');
  };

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
      const result = await api.post<PurchaseResponse>('/api/data/topup', {
        provider,
        customerId: account.trim(),
        planId,
        ...(pin ? { pin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      }, { timeoutMs: BILL_REQUEST_TIMEOUT_MS });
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
      if (isIndeterminateOutcome(e)) {
        setCheckout(false);
        setUnconfirmed(true);
        return;
      }
      const refunded = describeRefundedError(e, purchaseDescription);
      if (refunded) {
        setCheckout(false);
        setReceiptTx(null);
        setOutcome(refunded);
        return;
      }
      const described = describePinOutcome(e);
      if (described.keepPinOpen) {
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
        {}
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
                {}
                <ProviderMark id={p.id} kind="broadband" size={28} />
                <Text style={[styles.providerLabel, { color: colors.foreground }]}>{p.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>

        {}
        {provider && (
          <>
            <CustomerVerifyBar
              label={accountLabel}
              placeholder={accountLabel}
              value={account}
              onChangeText={setAccount}
              kind="broadband"
              productKey={provider}
              identifier="alphanumeric"
              noun="account"
              onVerified={setAccountName}
              onStateChange={setVerifyState}
            />
            {}
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>
              As it appears on your {providers.find((p) => p.id === provider)?.label} bill.
            </Text>
          </>
        )}

        {}
        {provider && (
          <>
            <Text style={[styles.label, { color: colors.mutedForeground }]}>Bundle</Text>
            {catalogueQ.isPending ? (
              <Text style={[styles.hint, { color: colors.mutedForeground }]}>Loading bundles…</Text>
            ) : catalogueQ.data && !catalogueQ.data.available ? (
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
        {}
        <Button
          testID="broadband-review"
          title={
            !provider
              ? 'Choose a provider'
              : !accountOk
                ? `Enter your ${accountLabel.toLowerCase()}`
                :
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
          biometricScope="transfer"
          title="Confirm broadband"
          amount={chargeAmount}
          productName={`${providers.find((p) => p.id === provider)?.label ?? provider} · ${chosenPlan.headline}`}
          brandId={provider ?? undefined}
          brandKind="network"
          processing={loading}
          error={pinError}
          rows={[
            { label: accountLabel, value: account.trim() },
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

export default function BroadbandScreenRoute() {
  return <BroadbandScreen key={useScreenInstance('/broadband')} />;
}
