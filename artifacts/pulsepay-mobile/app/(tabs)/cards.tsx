import React, { useCallback, useState } from 'react';
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api } from '@/lib/api';
import { useManualRefresh } from '@/lib/useManualRefresh';
import { CardCarousel } from '@/components/CardCarousel';
import { CardSubscriptionRow, CardTransactionRow, type CardSubscriptionSummary } from '@/components/CardActivity';
import { OptionSheet, type SheetOption } from '@/components/OptionSheet';
import { SectionPinGate } from '@/components/SectionPinGate';
import { Banner } from '@/components/StateViews';
import { formatCardAmount } from '@/lib/cardFx';
import type { CardTransaction } from '@/lib/cardMerchants';
import type { Card, CardRecovery } from '@/lib/types';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { CARD_SECTION_ROUTES } from '@/context/CardSessionContext';

/**
 * The Cards tab: the card you are looking at, four round actions under it, then the subscriptions
 * and recent payments on that card. Every action and list follows the card on screen in the carousel.
 */

/** A round action under the card. `emphasis: 'primary'` is filled in the brand colour. */
interface RoundAction {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  emphasis: 'primary' | 'standard';
  onPress: () => void;
}

const RECENT_LIMIT = 5;

function CardsScreen() {
  const colors = useColors();
  const { heroTopPad, tabBarClearance } = useScreenLayout();

  const { data, isLoading, refetch } = useQuery({
    queryKey: ['cards'],
    queryFn: () => api.get<Card[]>('/api/cards'),
    retry: 1,
  });

  /* The spinner belongs to the pull, not to the 15-second poll. See `lib/useManualRefresh.ts`. */
  const manual = useManualRefresh(refetch);

  const cards = data ?? [];

  // The carousel reports the card on screen; the actions and lists below act on it.
  const [activeCard, setActiveCard] = useState<Card | undefined>(undefined);
  const onActiveChange = useCallback((card: Card | undefined) => setActiveCard(card), []);

  // What the customer owes on a reversed card withdrawal. It blocks funding and withdrawals, so it shows first.
  const recoveryQ = useQuery({
    queryKey: ['card-recovery'],
    queryFn: () => api.get<CardRecovery>('/api/cards/recovery'),
    retry: 1,
    staleTime: 15_000,
  });
  const recovery = recoveryQ.data;

  // Before the carousel reports its first card, it is showing index 0.
  const target = activeCard ?? cards[0];
  const targetPending = target?.status === 'pending';
  const hasPendingCard = cards.some((card) => card.status === 'pending');

  // Does nothing for a pending card, rather than falling through to another flow.
  const openTarget = (params?: Record<string, string>) => {
    if (!target || target.status === 'pending') return;
    router.push({ pathname: '/card-detail', params: { cardId: target.cardId, ...params } });
  };

  // From the server's derived state: a freeze PulsePay applied for unpaid fees is not the customer's to lift.
  const frozenByCustomer = target?.state === 'FROZEN_BY_CUSTOMER';

  const txQ = useQuery({
    queryKey: ['card-transactions', target?.cardId],
    queryFn: () => api.get<CardTransaction[]>(`/api/cards/${target!.cardId}/transactions`),
    enabled: !!target && !targetPending,
    staleTime: 30_000,
    retry: false,
  });
  const recent = (txQ.data ?? []).slice(0, RECENT_LIMIT);

  const subsQ = useQuery({
    queryKey: ['subscriptions', 'card-merchants'],
    queryFn: () => api.get<{ merchants: CardSubscriptionSummary[] }>('/api/subscriptions/card-merchants'),
    enabled: cards.length > 0,
    retry: 1,
    staleTime: 5 * 60 * 1000,
  });
  const cardSubs = (subsQ.data?.merchants ?? []).filter((s) => s.cardId === target?.cardId);

  const [moreOpen, setMoreOpen] = useState(false);

  const roundActions: RoundAction[] = [
    { icon: 'plus', label: 'Add Money', emphasis: 'primary', onPress: () => openTarget({ intent: 'fund' }) },
    { icon: 'eye', label: 'Details', emphasis: 'standard', onPress: () => openTarget({ intent: 'reveal' }) },
    { icon: 'settings', label: 'Settings', emphasis: 'standard', onPress: () => openTarget({ intent: 'settings' }) },
    { icon: 'more-horizontal', label: 'More', emphasis: 'standard', onPress: () => setMoreOpen(true) },
  ];

  const moreActions: SheetOption[] = [
    { key: 'withdraw', icon: 'arrow-up-right', label: 'Withdraw', description: 'Move money back to your wallet', onPress: () => openTarget({ intent: 'withdraw' }) },
    {
      key: 'freeze',
      icon: frozenByCustomer ? 'play-circle' : 'pause-circle',
      label: frozenByCustomer ? 'Unfreeze' : 'Freeze',
      description: frozenByCustomer ? 'Allow payments again' : 'Stop all payments until you unfreeze',
      onPress: () => openTarget(),
    },
    { key: 'transactions', icon: 'list', label: 'Transactions', description: 'Everything this card paid for', onPress: () => openTarget({ intent: 'transactions' }) },
    { key: 'new-card', icon: 'plus-circle', label: 'Request New Card', description: 'Naira or dollar', onPress: () => router.push('/create-card') },
  ];

  const visibleMoreActions = hasPendingCard
    ? moreActions.filter((action) => action.label !== 'Request New Card')
    : moreActions;

  const hasCards = !isLoading && cards.length > 0;

  return (
    <SectionPinGate
      title="Your cards are protected"
      summary="Enter your transaction PIN to see your card numbers and balances."
    >
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScrollView
        style={styles.flex}
        contentContainerStyle={{ paddingBottom: tabBarClearance }}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl refreshing={manual.refreshing} onRefresh={manual.onRefresh} tintColor={colors.primary} />
        }
      >
        <View style={[styles.header, { paddingTop: heroTopPad }]}>
          <Text style={[styles.headerTitle, { color: colors.foreground }]}>Cards</Text>
        </View>

        {recovery?.restricted ? (
          <View style={styles.recoveryWrap}>
            <Banner
              tone="warning"
              title={`${formatCardAmount(recovery.outstandingNgn, 'NGN')} to settle`}
              message={
                'A card withdrawal was reversed after it had been paid to your wallet. ' +
                'Outgoing payments are paused until it is settled. Add money and we will recover it automatically.'
              }
            />
          </View>
        ) : null}

        {hasCards && (
          <>
            <CardCarousel
              cards={cards}
              onActiveChange={onActiveChange}
              onPressCard={(card) => router.push({ pathname: '/card-detail', params: { cardId: card.cardId } })}
            />

            {targetPending && (
              <View style={[styles.balanceStrip, { backgroundColor: colors.card, borderColor: colors.border }]}>
                {target?.issuanceOperatorActionRequired
                  ? <Feather name="alert-triangle" size={18} color={colors.primary} />
                  : <ActivityIndicator size="small" color={colors.primary} />}
                <Text style={[styles.balanceStripLabel, { color: colors.foreground, flex: 1 }]}>
                  {target?.issuanceMessage ?? 'This card is still being issued. Actions stay unavailable until it is ready.'}
                </Text>
              </View>
            )}

            {!!target && (
              <View style={styles.balance} testID="card-available-balance">
                <Text style={[styles.balanceLabel, { color: colors.mutedForeground }]}>Available balance</Text>
                <Text
                  style={[styles.balanceValue, { color: colors.foreground }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.7}
                >
                  {formatCardAmount(
                    typeof target.balance === 'string' ? parseFloat(target.balance) || 0 : target.balance ?? 0,
                    target.currency,
                  )}
                </Text>
              </View>
            )}

            <View style={styles.primaryActionRow}>
              {roundActions.map((a) => {
                const filled = a.emphasis === 'primary';
                return (
                  <TouchableOpacity
                    key={a.label}
                    disabled={targetPending}
                    style={[styles.roundAction, targetPending ? { opacity: 0.45 } : null]}
                    onPress={a.onPress}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                    accessibilityLabel={a.label}
                    testID={`card-action-${a.label.toLowerCase().replace(/\s+/g, '-')}`}
                  >
                    <View
                      style={[
                        styles.roundIcon,
                        filled
                          ? { backgroundColor: colors.primary, borderColor: colors.primary }
                          : { backgroundColor: colors.card, borderColor: colors.border },
                      ]}
                    >
                      <Feather name={a.icon} size={20} color={filled ? colors.primaryForeground : colors.foreground} />
                    </View>
                    <Text style={[styles.roundLabel, { color: colors.foreground }]}>{a.label}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {cardSubs.length > 0 ? (
              <>
                <View style={styles.sectionHead}>
                  <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Active subscriptions</Text>
                  <TouchableOpacity onPress={() => router.push('/subscriptions')} hitSlop={8} accessibilityRole="button">
                    <Text style={[styles.sectionLink, { color: colors.primary }]}>Manage</Text>
                  </TouchableOpacity>
                </View>
                <View style={[styles.group, { backgroundColor: colors.card, borderColor: colors.border }]}>
                  {cardSubs.map((s, i) => (
                    <CardSubscriptionRow
                      key={s.merchantKey}
                      sub={s}
                      network={target?.cardType}
                      onPress={() => router.push('/subscriptions')}
                      last={i === cardSubs.length - 1}
                    />
                  ))}
                </View>
              </>
            ) : null}

            {!targetPending ? (
              <>
                <View style={styles.sectionHead}>
                  <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Recent transactions</Text>
                  {recent.length > 0 ? (
                    <TouchableOpacity onPress={() => openTarget({ intent: 'transactions' })} hitSlop={8} accessibilityRole="button">
                      <Text style={[styles.sectionLink, { color: colors.primary }]}>See all</Text>
                    </TouchableOpacity>
                  ) : null}
                </View>
                {txQ.isLoading ? (
                  <ActivityIndicator style={styles.listLoader} color={colors.primary} />
                ) : recent.length === 0 ? (
                  <Text style={[styles.listEmpty, { color: colors.mutedForeground }]}>
                    {txQ.isError ? 'We could not load this card\u2019s payments. Pull down to try again.' : 'Payments made with this card will show here.'}
                  </Text>
                ) : (
                  <View style={[styles.group, { backgroundColor: colors.card, borderColor: colors.border }]}>
                    {recent.map((tx, i) => (
                      <CardTransactionRow
                        key={tx.id}
                        tx={tx}
                        network={target?.cardType}
                        onPress={() => openTarget({ intent: 'transactions' })}
                        last={i === recent.length - 1}
                      />
                    ))}
                  </View>
                )}
              </>
            ) : null}
          </>
        )}

        {isLoading ? <ActivityIndicator style={styles.loader} color={colors.primary} /> : null}

        {!isLoading && cards.length === 0 ? (
          <View style={styles.empty}>
            <View style={[styles.emptyIcon, { backgroundColor: colors.tile }]}>
              <Feather name="credit-card" size={30} color={colors.tileInk} />
            </View>
            <Text style={[styles.emptyTitle, { color: colors.foreground }]}>No cards yet</Text>
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
              Create a Visa, Mastercard or Verve virtual card to pay online.
            </Text>
            <TouchableOpacity
              style={[styles.createBtn, { backgroundColor: colors.primaryFill, borderRadius: colors.radius }]}
              onPress={() => router.push('/create-card')}
              accessibilityRole="button"
            >
              <Text style={[styles.createBtnText, { color: colors.primaryForeground }]}>Create Card</Text>
            </TouchableOpacity>
          </View>
        ) : null}
      </ScrollView>

      <OptionSheet
        visible={moreOpen}
        onDismiss={() => setMoreOpen(false)}
        title="More"
        options={visibleMoreActions}
        testID="sheet-card-more"
      />
    </View>
    </SectionPinGate>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { paddingHorizontal: 20, paddingBottom: 12 },
  headerTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 22 },
  recoveryWrap: { paddingHorizontal: 16, paddingBottom: 12 },
  balanceStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginHorizontal: 20,
    marginTop: 16,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  balanceStripLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  balance: { alignItems: 'center', marginTop: 16, paddingHorizontal: 20, gap: 2 },
  balanceLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  balanceValue: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 26 },
  primaryActionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-around',
    paddingHorizontal: 20,
    paddingTop: 18,
    paddingBottom: 4,
  },
  roundAction: { alignItems: 'center', gap: 8, minWidth: 68 },
  roundIcon: {
    width: 54,
    height: 54,
    borderRadius: 27,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
  },
  roundLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    marginTop: 24,
    marginBottom: 10,
  },
  sectionTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 16 },
  sectionLink: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  group: { marginHorizontal: 20, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  listLoader: { marginTop: 12 },
  listEmpty: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, paddingHorizontal: 20 },
  loader: { marginTop: 40 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 50, paddingHorizontal: 32 },
  emptyIcon: { width: 72, height: 72, borderRadius: 36, alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  emptyTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 18 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  createBtn: { marginTop: 8, paddingHorizontal: 24, paddingVertical: 12 },
  createBtnText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
});

/** Remounted on each visit to the card section, so it opens fresh. */
export default function CardsScreenRoute() {
  return <CardsScreen key={useScreenInstance(CARD_SECTION_ROUTES)} />;
}
