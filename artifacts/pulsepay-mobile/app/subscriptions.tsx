import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { SHEET_BOTTOM_BREATHING_ROOM } from '@/lib/layout';
import { Button } from '@/components/Button';
import { api, formatDate, formatNaira } from '@/lib/api';
import { useManualRefresh } from '@/lib/useManualRefresh';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { SUBSCRIPTIONS_SECTION_ROUTES } from '@/lib/screenInstanceLogic';
import {
  frequencyLabel,
  subscriptionChargeDisplay,
  subscriptionStatusPresentation,
  subscriptionTitle,
  SUBSCRIPTION_SETUP_ROUTES,
  type Subscription,
  type SubscriptionTone,
} from '@/lib/subscriptionsLogic';

function toneColor(tone: SubscriptionTone, colors: ReturnType<typeof useColors>): string {
  if (tone === 'success') return colors.success;
  if (tone === 'warning') return colors.warning;
  if (tone === 'destructive') return colors.destructive;
  return colors.mutedForeground;
}

const SUBS_KEY = ['subscriptions'] as const;

function SubscriptionsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const [showCreate, setShowCreate] = useState(false);

  type CardMerchantSubscription = {
    merchantKey: string;
    label: string;
    logoUrl: string | null;
    cardId: string | null;
    currency: string;
    lastAmount: string;
    lastChargedAt: string | null;
    chargeCount: number;
    reason: string | null;
  };

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: SUBS_KEY,
    queryFn: () => api.get<Subscription[]>('/api/subscriptions'),
    retry: 1,
  });

  const manual = useManualRefresh(refetch);

  const subs = useMemo(() => data ?? [], [data]);

  const cardSubsQ = useQuery({
    queryKey: ['subscriptions', 'card-merchants'],
    queryFn: () =>
      api.get<{ merchants: CardMerchantSubscription[] }>('/api/subscriptions/card-merchants'),
    retry: 1,
    staleTime: 5 * 60 * 1000,
  });
  const cardSubs = useMemo(() => cardSubsQ.data?.merchants ?? [], [cardSubsQ.data]);

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title="Subscriptions"
        subtitle="Manage your recurring payments"
        right={
          <TouchableOpacity
            onPress={() => setShowCreate(true)}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel="Automate a bill"
            style={[styles.addBtn, { backgroundColor: colors.primaryFill }]}
          >
            <Feather name="plus" size={20} color={colors.primaryForeground} />
          </TouchableOpacity>
        }
      />

      <FlatList
        data={subs}
        keyExtractor={(s) => String(s.id)}
        contentContainerStyle={[styles.list, { paddingBottom: bottomPad + 24 }]}
        onRefresh={manual.onRefresh}
        refreshing={manual.refreshing}
        ItemSeparatorComponent={() => <View style={{ height: 12 }} />}
        renderItem={({ item }) => {
          const status = subscriptionStatusPresentation(item);
          const tone = toneColor(status.tone, colors);
          const charge = subscriptionChargeDisplay(item, formatNaira);
          return (
            <TouchableOpacity
              style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
              onPress={() =>
                router.push({ pathname: '/subscription-detail', params: { id: String(item.id) } })
              }
              accessibilityRole="button"
            >
              <View style={[styles.cardStripe, { backgroundColor: tone }]} />
              <View style={styles.cardBody}>
                <View style={styles.cardTop}>
                  <View style={{ flex: 1 }}>
                    {}
                    <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={1}>
                      {subscriptionTitle(item)}
                    </Text>
                    <Text style={[styles.freq, { color: colors.mutedForeground }]}>
                      {frequencyLabel(item.frequency)}
                    </Text>
                  </View>
                  <View style={[styles.badge, { backgroundColor: `${tone}18` }]}>
                    <Text style={[styles.badgeText, { color: tone }]}>{status.label}</Text>
                  </View>
                </View>
                <View style={styles.cardBottom}>
                  {}
                  <Text style={[styles.amount, { color: colors.foreground }]}>{charge.headline}</Text>
                  <Text style={[styles.next, { color: colors.mutedForeground }]}>
                    Next: {formatDate(item.nextPaymentDate)}
                  </Text>
                </View>
                {charge.caption && (
                  <Text
                    style={[styles.chargeBreakdown, { color: colors.mutedForeground }]}
                    numberOfLines={1}
                  >
                    {charge.caption}
                  </Text>
                )}
              </View>
              <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
            </TouchableOpacity>
          );
        }}
        ListFooterComponent={
          cardSubs.length > 0 ? (
            <View style={styles.cardSubsSection}>
              <View style={styles.cardSubsHead}>
                <Text style={[styles.sectionTitle, { color: colors.foreground }]}>On your cards</Text>
                <View style={[styles.trackedPill, { backgroundColor: colors.muted }]}>
                  <Feather name="eye" size={11} color={colors.mutedForeground} />
                  <Text style={[styles.trackedPillText, { color: colors.mutedForeground }]}>Tracked</Text>
                </View>
              </View>
              {}
              <Text style={[styles.cardSubsHint, { color: colors.mutedForeground }]}>
                Charges these merchants make against your card. To stop one, cancel it with the
                merchant — or freeze the card from Cards.
              </Text>

              {cardSubs.map((m) => (
                <View
                  key={m.merchantKey}
                  style={[styles.cardSubRow, { backgroundColor: colors.card, borderColor: colors.border }]}
                >
                  {}
                  {m.logoUrl ? (
                    <Image source={{ uri: m.logoUrl }} style={styles.cardSubLogo} contentFit="contain" />
                  ) : (
                    <View style={[styles.cardSubLogo, styles.cardSubLogoFallback, { backgroundColor: colors.muted }]}>
                      <Text style={[styles.cardSubInitial, { color: colors.mutedForeground }]}>
                        {(m.label || '?').trim().charAt(0).toUpperCase()}
                      </Text>
                    </View>
                  )}
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={1}>
                      {m.label}
                    </Text>
                    <Text style={[styles.freq, { color: colors.mutedForeground }]} numberOfLines={1}>
                      {m.chargeCount > 1 ? `${m.chargeCount} charges` : 'Seen once'}
                      {m.lastChargedAt ? ` · last ${formatDate(m.lastChargedAt)}` : ''}
                    </Text>
                  </View>
                  <Text style={[styles.amount, { color: colors.foreground }]}>
                    {m.currency === 'NGN'
                      ? formatNaira(Number(m.lastAmount))
                      : `${m.currency} ${Number(m.lastAmount).toFixed(2)}`}
                  </Text>
                </View>
              ))}
            </View>
          ) : null
        }
        ListEmptyComponent={
          isLoading ? (
            <ActivityIndicator style={styles.loader} color={colors.primary} />
          ) : isError ? (
            <View style={styles.empty}>
              <Feather name="wifi-off" size={40} color={colors.mutedForeground} />
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>Couldn't load subscriptions</Text>
              <TouchableOpacity onPress={() => refetch()}>
                <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={styles.empty}>
              <Feather name="zap" size={40} color={colors.mutedForeground} />
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>No subscriptions yet</Text>
              <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
                Have PulsePay pay a bill for you on repeat — airtime, data, cable TV or
                electricity.
              </Text>
              <Button title="Automate a bill" onPress={() => setShowCreate(true)} style={{ marginTop: 6 }} />
            </View>
          )
        }
      />

      <SetUpSubscriptionSheet visible={showCreate} onClose={() => setShowCreate(false)} />
    </View>
  );
}

function SetUpSubscriptionSheet({
  visible,
  onClose,
}: {
  visible: boolean;
  onClose: () => void;
}) {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();

  return (
    <Modal visible={visible} transparent animationType="slide" statusBarTranslucent onRequestClose={onClose}>
      <View style={styles.sheetFill}>
        <TouchableOpacity style={styles.sheetScrim} onPress={onClose} accessibilityLabel="Dismiss" />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.background,
              paddingBottom: bottomPad + SHEET_BOTTOM_BREATHING_ROOM,
            },
          ]}
        >
          <View style={styles.modalHeader}>
            <Text style={[styles.modalTitle, { color: colors.foreground }]}>Automate a bill</Text>
            <TouchableOpacity onPress={onClose} hitSlop={10} accessibilityRole="button" accessibilityLabel="Close">
              <Feather name="x" size={22} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>

          {}
          {}
          <Text style={[styles.sheetIntro, { color: colors.mutedForeground }]}>
            Pick what you want paid on repeat. You will choose the package and enter the number on
            the next screen, then switch on auto-renew and choose whether the first payment is today
            or next month.
          </Text>

          {SUBSCRIPTION_SETUP_ROUTES.map((option) => (
            <TouchableOpacity
              key={option.kind}
              onPress={() => {
                onClose();
                router.push({ pathname: option.route as any, params: { automate: String(Date.now()) } });
              }}
              style={[styles.setupRow, { borderColor: colors.border, backgroundColor: colors.card }]}
              accessibilityRole="button"
              accessibilityLabel={`${option.label}. ${option.detail}`}
              testID={`setup-subscription-${option.kind}`}
            >
              <View style={[styles.setupIcon, { backgroundColor: colors.primaryFill }]}>
                <Feather name={option.icon as any} size={18} color={colors.primaryForeground} />
              </View>
              <View style={styles.flex}>
                <Text style={[styles.setupLabel, { color: colors.foreground }]}>{option.label}</Text>
                <Text style={[styles.setupDetail, { color: colors.mutedForeground }]}>{option.detail}</Text>
              </View>
              <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
            </TouchableOpacity>
          ))}

          {}
          <Text style={[styles.sheetFoot, { color: colors.mutedForeground }]}>
            Netflix, Spotify and other card subscriptions are billed by the merchant to your card.
            They show under "On your cards" below once they charge.
          </Text>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  sheetFill: { flex: 1, justifyContent: 'flex-end' },
  sheetScrim: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.5)' },
  sheet: { borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 20, gap: 10 },
  sheetIntro: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19, marginBottom: 4 },
  sheetFoot: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17, marginTop: 6 },
  setupRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  setupIcon: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  setupLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  setupDetail: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 1 },
  addBtn: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  list: { paddingHorizontal: 20, paddingTop: 4 },
  cardSubsSection: { marginTop: 28, gap: 10 },
  cardSubsHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sectionTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  trackedPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
  },
  trackedPillText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 10.5 },
  cardSubsHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  cardSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  cardSubLogo: { width: 38, height: 38, borderRadius: 11 },
  cardSubLogoFallback: { alignItems: 'center', justifyContent: 'center' },
  cardSubInitial: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 16 },

  card: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    overflow: 'hidden',
    paddingRight: 12,
  },
  cardStripe: { width: 4, alignSelf: 'stretch' },
  cardBody: { flex: 1, padding: 14, gap: 12 },
  cardTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  name: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16, textTransform: 'capitalize' },
  freq: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  badge: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 12 },
  badgeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11 },
  cardBottom: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between' },
  amount:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20, letterSpacing: 0 },
  next: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  chargeBreakdown: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: 4 },
  loader: { marginTop: 60 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 70, paddingHorizontal: 40 },
  emptyTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 4 },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  modalSheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 18, gap: 12 },
  modalHeader: { flexDirection: 'row', alignItems: 'flex-start' },
  modalTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 19 },
  modalSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: 2 },
  field: { gap: 6 },
  label: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
  input: {
    borderWidth: 1.5,
    borderRadius: 12,
    paddingHorizontal: 14,
    height: 50,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 15,
  },
  chargeNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
});

export default function SubscriptionsScreenRoute() {
  return <SubscriptionsScreen key={useScreenInstance(SUBSCRIPTIONS_SECTION_ROUTES)} />;
}
