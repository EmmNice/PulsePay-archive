import React, { useMemo, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { api, formatNaira, newIdempotencyKey, parseAmount } from '@/lib/api';
import { BILL_REQUEST_TIMEOUT_MS } from '@/lib/apiTimeouts';
import { toUserMessage } from '@/lib/errors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { CurrencyInput } from '@/components/CurrencyInput';
import { CheckoutSheet } from '@/components/CheckoutSheet';
import {
  PULSEGIFTS_NAME,
  amountOptionsFor,
  describeIdempotencyConflict,
  describeVoucherPurchase,
  formatPlainNaira,
  validateVoucherAmount,
  type VoucherProduct,
  type VoucherPurchaseResponse,
} from '@/lib/voucherLogic';

export default function GiftCardBuyRoute() {
  const instance = useScreenInstance('/gift-card-buy');
  return <GiftCardBuyScreen key={instance} />;
}

function GiftCardBuyScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const queryClient = useQueryClient();
  const params = useLocalSearchParams<{ code?: string; name?: string }>();
  const productCode = typeof params.code === 'string' ? params.code : '';

  const [amountText, setAmountText] = useState('');
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [pinError, setPinError] = useState<string | undefined>();
  const [formError, setFormError] = useState<string | null>(null);
  const [result, setResult] = useState<VoucherPurchaseResponse | null>(null);
  const [conflictNotice, setConflictNotice] = useState<{ title: string; message: string } | null>(null);

  const [idempotencyKey] = useState(() => newIdempotencyKey());

  const catalogueQ = useQuery({
    queryKey: ['vouchers-catalogue'],
    queryFn: async () =>
      (await api.get<{ products: VoucherProduct[] }>('/api/vouchers/catalogue')).products ?? [],
    staleTime: 10 * 60_000,
    refetchInterval: false,
    retry: 1,
  });

  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: async () => await api.get<{ balance?: string | number }>('/api/wallet'),
    retry: 1,
  });

  const product = useMemo(
    () => (catalogueQ.data ?? []).find((p) => p.code === productCode) ?? null,
    [catalogueQ.data, productCode],
  );

  const amount = parseAmount(amountText);
  const picker = product ? amountOptionsFor(product) : null;
  const validity = product ? validateVoucherAmount(product, amount) : { ok: false, message: null };

  async function submitPurchase(pin?: string, biometricAuthorization?: string) {
    if (!product || amount === null) return;
    setProcessing(true);
    setPinError(undefined);
    try {
      const res = await api.post<VoucherPurchaseResponse>(
        '/api/vouchers/purchase',
        {
          productCode: product.code,
          amount: String(amount),
          ...(pin ? { pin } : {}),
          ...(biometricAuthorization ? { biometricAuthorization } : {}),
        },
        { idempotencyKey, timeoutMs: BILL_REQUEST_TIMEOUT_MS },
      );
      setCheckoutOpen(false);
      setResult(res);
    } catch (err: any) {
      const conflict = err?.status === 409 ? describeIdempotencyConflict(err?.code ?? err?.data?.code) : null;
      if (conflict) {
        setCheckoutOpen(false);
        setConflictNotice(conflict);
        return;
      }

      if (err?.status === 409 && err?.data && typeof err.data === 'object') {
        setCheckoutOpen(false);
        setResult(err.data as VoucherPurchaseResponse);
        return;
      }
      if (err?.status === 401 || err?.status === 403) {
        setPinError(toUserMessage(err, 'bill'));
        return;
      }
      setCheckoutOpen(false);
      setFormError(toUserMessage(err, 'bill'));
    } finally {
      setProcessing(false);
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });
      void queryClient.invalidateQueries({ queryKey: ['transactions'] });
      void queryClient.invalidateQueries({ queryKey: ['vouchers'] });
    }
  }

  if (conflictNotice) {
    return (
      <View style={[styles.screen, { backgroundColor: colors.background }]}>
        <ScreenHeader title={conflictNotice.title} onBack={() => router.replace('/gift-cards')} />
        <ScrollView contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 24 }]}>
          <View style={[styles.resultCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={[styles.resultIcon, { backgroundColor: `${colors.mutedForeground}15` }]}>
              <Feather name="clock" size={24} color={colors.mutedForeground} />
            </View>
            <Text style={[styles.resultTitle, { color: colors.foreground }]}>{conflictNotice.title}</Text>
            <Text style={[styles.resultBody, { color: colors.mutedForeground }]}>{conflictNotice.message}</Text>
          </View>
          <Button title="See my gift cards" size="lg" onPress={() => router.replace('/gift-cards')} />
        </ScrollView>
      </View>
    );
  }

  if (result) {
    const described = describeVoucherPurchase(result);
    return (
      <View style={[styles.screen, { backgroundColor: colors.background }]}>
        <ScreenHeader title={described.title} onBack={() => router.replace('/gift-cards')} />
        <ScrollView contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 24 }]}>
          <View style={[styles.resultCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View
              style={[
                styles.resultIcon,
                {
                  backgroundColor:
                    described.outcome === 'issued'
                      ? `${colors.primary}18`
                      : described.outcome === 'refunded'
                        ? `${colors.destructive}15`
                        : `${colors.mutedForeground}15`,
                },
              ]}
            >
              <Feather
                name={described.outcome === 'issued' ? 'check' : described.outcome === 'refunded' ? 'x' : 'clock'}
                size={24}
                color={
                  described.outcome === 'issued'
                    ? colors.primary
                    : described.outcome === 'refunded'
                      ? colors.destructive
                      : colors.mutedForeground
                }
              />
            </View>
            <Text style={[styles.resultTitle, { color: colors.foreground }]}>{described.title}</Text>
            <Text style={[styles.resultBody, { color: colors.mutedForeground }]}>{described.message}</Text>
            {result.amount !== undefined && result.amount !== null && (
              <Text style={[styles.resultAmount, { color: colors.foreground }]}>{formatNaira(result.amount)}</Text>
            )}
          </View>

          {described.canViewCode && result.orderId ? (
            <Button
              title="See my code"
              size="lg"
              onPress={() =>
                router.replace({ pathname: '/gift-card-detail', params: { id: String(result.orderId) } })
              }
            />
          ) : (
            <Button title="Done" size="lg" onPress={() => router.replace('/gift-cards')} />
          )}
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <ScreenHeader title={(typeof params.name === 'string' && params.name) || PULSEGIFTS_NAME} subtitle="Choose an amount" />

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 24 }]}
        keyboardShouldPersistTaps="handled"
      >
        {catalogueQ.isLoading && (
          <View style={styles.centre}>
            <ActivityIndicator color={colors.primary} />
          </View>
        )}

        {!catalogueQ.isLoading && !product && (
          <View style={[styles.notice, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.noticeTitle, { color: colors.foreground }]}>This gift card is not available</Text>
            <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
              Nothing has been charged. Please pick another one.
            </Text>
          </View>
        )}

        {product && picker && (
          <>
            {picker.options.length > 0 && (
              <View style={styles.section}>
                <Text style={[styles.sectionLabel, { color: colors.foreground }]}>
                  {picker.allowsCustomAmount ? 'Popular amounts' : 'Available amounts'}
                </Text>
                <View style={styles.chips}>
                  {picker.options.map((value) => {
                    const selected = amount === value;
                    return (
                      <TouchableOpacity
                        key={value}
                        onPress={() => {
                          setAmountText(String(value));
                          setFormError(null);
                        }}
                        style={[
                          styles.chip,
                          {
                            borderColor: selected ? colors.primary : colors.border,
                            backgroundColor: selected ? `${colors.primary}12` : colors.card,
                          },
                        ]}
                        accessibilityLabel={`${formatPlainNaira(value)} gift card`}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            { color: selected ? colors.primary : colors.foreground },
                          ]}
                        >
                          {formatPlainNaira(value)}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>
            )}

            {picker.allowsCustomAmount && (
              <View style={styles.section}>
                <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Or enter an amount</Text>
                <CurrencyInput
                  value={amountText}
                  onChangeValue={(v: string) => {
                    setAmountText(v);
                    setFormError(null);
                  }}
                />
                {(picker.min !== null || picker.max !== null) && (
                  <Text style={[styles.hint, { color: colors.mutedForeground }]}>
                    {picker.min !== null && picker.max !== null
                      ? `Between ${formatPlainNaira(picker.min)} and ${formatPlainNaira(picker.max)}`
                      : picker.min !== null
                        ? `From ${formatPlainNaira(picker.min)}`
                        : `Up to ${formatPlainNaira(picker.max!)}`}
                  </Text>
                )}
              </View>
            )}

            {}
            <View style={[styles.notice, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
                Your code is kept in the app and shown only after you confirm your PIN. Anyone who has the
                code and PIN can spend it, so treat it like cash.
              </Text>
            </View>

            {(formError || (amount !== null && !validity.ok && validity.message)) && (
              <Text style={[styles.error, { color: colors.destructive }]}>
                {formError ?? validity.message}
              </Text>
            )}

            <Button
              title="Continue"
              size="lg"
              disabled={!validity.ok}
              onPress={() => {
                setPinError(undefined);
                setCheckoutOpen(true);
              }}
            />
          </>
        )}
      </ScrollView>

      {product && amount !== null && (
        <CheckoutSheet
          visible={checkoutOpen}
          onClose={() => setCheckoutOpen(false)}
          onAuthorize={(pin) => void submitPurchase(pin)}
          title="Confirm gift card"
          amount={amount}
          productName={`${product.name} gift card`}
          rows={[
            { label: 'Gift card', value: product.name },
            { label: 'Value', value: formatNaira(amount) },
          ]}
          sourceBalance={Number(walletQ.data?.balance ?? NaN)}
          confirmLabel="Buy gift card"
          processing={processing}
          error={pinError}
          biometricScope="voucher_purchase"
          onBiometricAuthorized={(nonce) => void submitPurchase(undefined, nonce)}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 20, gap: 20, flexGrow: 1 },
  section: { gap: 10 },
  sectionLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  chip: { paddingHorizontal: 16, paddingVertical: 11, borderRadius: 12, borderWidth: 1 },
  chipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, lineHeight: 19 },
  centre: { paddingVertical: 40, alignItems: 'center' },
  notice: { padding: 16, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, gap: 6 },
  noticeTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  noticeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
  resultCard: {
    padding: 22,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    gap: 10,
  },
  resultIcon: { width: 56, height: 56, borderRadius: 28, alignItems: 'center', justifyContent: 'center' },
  resultTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20, letterSpacing: 0 },
  resultBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 21, textAlign: 'center' },
  resultAmount: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 24, letterSpacing: 0, marginTop: 4 },
});
