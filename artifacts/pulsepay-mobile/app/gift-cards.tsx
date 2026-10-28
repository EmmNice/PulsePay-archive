import React, { useMemo, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';

import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api, formatNaira } from '@/lib/api';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import {
  PULSEGIFTS_NAME,
  filterVoucherProducts,
  voucherStatusLabel,
  type VoucherOrderSummary,
  type VoucherProduct,
} from '@/lib/voucherLogic';

export default function GiftCardsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const [query, setQuery] = useState('');

  const catalogueQ = useQuery({
    queryKey: ['vouchers-catalogue'],
    queryFn: async () =>
      (await api.get<{ products: VoucherProduct[] }>('/api/vouchers/catalogue')).products ?? [],
    staleTime: 10 * 60_000,
    refetchInterval: false,
    retry: 1,
  });

  const mineQ = useQuery({
    queryKey: ['vouchers'],
    queryFn: async () =>
      (await api.get<{ vouchers: VoucherOrderSummary[] }>('/api/vouchers')).vouchers ?? [],
    retry: 1,
  });

  const products = useMemo(
    () => filterVoucherProducts(catalogueQ.data ?? [], query),
    [catalogueQ.data, query],
  );

  const mine = mineQ.data ?? [];
  const active = useMemo(
    () => mine.filter((v) => v.status === 'issued' || v.status === 'pending'),
    [mine],
  );

  const disabled = catalogueQ.isError;

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <ScreenHeader title={PULSEGIFTS_NAME} subtitle="Gift cards you can spend in store or online" />

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 24 }]}
        keyboardShouldPersistTaps="handled"
      >
        {active.length > 0 && (
          <View style={styles.section}>
            <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Your gift cards</Text>
            <View style={styles.list}>
              {active.map((v) => (
                <OwnedCard key={v.id} voucher={v} />
              ))}
            </View>
          </View>
        )}

        {}
        {disabled && active.length === 0 && (
          <View style={styles.empty}>
            <View style={[styles.emptyIcon, { backgroundColor: `${colors.primary}18` }]}>
              <Feather name="award" size={40} color={colors.primary} />
            </View>
            <Text style={[styles.emptyTitle, { color: colors.foreground }]}>
              Gift cards are unavailable right now
            </Text>
            <Text style={[styles.emptyBody, { color: colors.mutedForeground }]}>
              Nothing has been charged. {PULSEGIFTS_NAME} lets you buy a gift card straight from your
              PulsePay wallet and spend it in store or online. Please check back shortly.
            </Text>
            <View style={styles.emptyCta}>
              <Button
                title="Try again"
                size="lg"
                loading={catalogueQ.isFetching}
                onPress={() => void catalogueQ.refetch()}
              />
            </View>
          </View>
        )}

        {}
        {disabled && active.length > 0 && (
          <View style={[styles.notice, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.noticeTitle, { color: colors.foreground }]}>
              Buying is unavailable right now
            </Text>
            <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
              Nothing has been charged. Your gift cards above are unaffected and their codes still work.
            </Text>
            <View style={styles.noticeCta}>
              <Button
                title="Try again"
                variant="outline"
                loading={catalogueQ.isFetching}
                onPress={() => void catalogueQ.refetch()}
              />
            </View>
          </View>
        )}

        <View style={disabled ? styles.sectionCollapsed : styles.section}>
          {}
          {!disabled && (
            <Text style={[styles.sectionLabel, { color: colors.foreground }]}>
              {active.length > 0 ? 'Buy another' : 'Choose a gift card'}
            </Text>
          )}

          {!disabled && (catalogueQ.data?.length ?? 0) > 8 && (
            <View style={[styles.search, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Feather name="search" size={16} color={colors.mutedForeground} />
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder="Search shops and categories"
                placeholderTextColor={colors.mutedForeground}
                style={[styles.searchInput, { color: colors.foreground }]}
                autoCorrect={false}
                returnKeyType="search"
              />
              {query.length > 0 && (
                <TouchableOpacity onPress={() => setQuery('')} hitSlop={10} accessibilityLabel="Clear search">
                  <Feather name="x" size={16} color={colors.mutedForeground} />
                </TouchableOpacity>
              )}
            </View>
          )}

          {catalogueQ.isLoading && (
            <View style={styles.centre}>
              <ActivityIndicator color={colors.primary} />
            </View>
          )}

          {!catalogueQ.isLoading && !disabled && products.length === 0 && (
            <View style={[styles.notice, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
                {query ? `No gift cards match “${query}”.` : 'No gift cards are available right now.'}
              </Text>
            </View>
          )}

          <View style={styles.list}>
            {products.map((p) => (
              <ProductRow key={p.code} product={p} />
            ))}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

function OwnedCard({ voucher }: { voucher: VoucherOrderSummary }) {
  const colors = useColors();
  const state = voucherStatusLabel(voucher.status);
  const tone =
    state.tone === 'positive' ? colors.primary : state.tone === 'negative' ? colors.destructive : colors.mutedForeground;

  return (
    <TouchableOpacity
      style={[styles.row, { backgroundColor: colors.card, borderColor: colors.border }]}
      onPress={() => router.push({ pathname: '/gift-card-detail', params: { id: String(voucher.id) } })}
      accessibilityLabel={`${voucher.productName ?? 'Gift card'}, ${state.label}`}
    >
      <View style={[styles.rowIcon, { backgroundColor: `${colors.primary}15` }]}>
        <Feather name="award" size={18} color={colors.primary} />
      </View>
      <View style={styles.rowBody}>
        <Text style={[styles.rowTitle, { color: colors.foreground }]} numberOfLines={1}>
          {voucher.productName ?? 'Gift card'}
        </Text>
        <Text style={[styles.rowMeta, { color: tone }]} numberOfLines={1}>
          {state.label}
        </Text>
      </View>
      <View style={styles.rowTrailing}>
        <Text style={[styles.rowAmount, { color: colors.foreground }]}>{formatNaira(voucher.faceValue)}</Text>
        <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
      </View>
    </TouchableOpacity>
  );
}

function ProductRow({ product }: { product: VoucherProduct }) {
  const colors = useColors();
  const subtitle = product.categories?.[0] ?? product.description ?? null;

  return (
    <TouchableOpacity
      style={[styles.row, { backgroundColor: colors.card, borderColor: colors.border }]}
      onPress={() =>
        router.push({ pathname: '/gift-card-buy', params: { code: product.code, name: product.name } })
      }
      accessibilityLabel={`Buy a ${product.name} gift card`}
    >
      <View style={[styles.rowIcon, { backgroundColor: `${colors.primary}15` }]}>
        <Feather name="shopping-bag" size={18} color={colors.primary} />
      </View>
      <View style={styles.rowBody}>
        <Text style={[styles.rowTitle, { color: colors.foreground }]} numberOfLines={1}>
          {product.name}
        </Text>
        {subtitle && (
          <Text style={[styles.rowMeta, { color: colors.mutedForeground }]} numberOfLines={1}>
            {subtitle}
          </Text>
        )}
      </View>
      <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 20, gap: 22, flexGrow: 1 },
  section: { gap: 12 },
  sectionCollapsed: { gap: 0 },
  sectionLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    height: 46,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  list: { gap: 10 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  rowIcon: { width: 38, height: 38, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  rowBody: { flex: 1, gap: 2 },
  rowTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  rowMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  rowTrailing: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowAmount: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  centre: { paddingVertical: 40, alignItems: 'center' },
  notice: { padding: 16, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, gap: 6 },
  noticeTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  noticeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
  noticeCta: { marginTop: 10, alignSelf: 'flex-start' },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 12 },
  emptyIcon: {
    width: 84,
    height: 84,
    borderRadius: 42,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 6,
  },
  emptyTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20, letterSpacing: 0, textAlign: 'center' },
  emptyBody: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
  emptyCta: { marginTop: 16, width: '100%' },
});
