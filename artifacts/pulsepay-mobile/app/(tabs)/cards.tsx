import React, { useMemo } from 'react';
import {
  ActivityIndicator,
  FlatList,
  RefreshControl,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useTabBarScroll } from '@/context/TabBarVisibilityContext';
import { api } from '@/lib/api';
import { CardItem } from '@/components/CardItem';
import { Banner } from '@/components/StateViews';
import { formatCardAmount } from '@/lib/cardFx';
import type { Card, CardRecovery } from '@/lib/types';

/**
 * The Cards tab.
 *
 * Rebuilt to mirror web's Cards page (`pages/VirtualCards.tsx`). It previously
 * showed only a plain "Virtual Cards / Spend online securely" heading and a `+`
 * button — none of the hero, none of the portfolio totals, and none of the
 * quick actions web has had for a while, which is what was reported.
 *
 * The hero is the SLATE-NAVY colourway, not coral, for the same reason web's
 * is: the coral hero used to sit directly above a coral NGN card and the card
 * disappeared into it. Navy is distinct from both card colourways (coral and
 * graphite).
 */

interface QuickAction {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  tint: string;
  onPress: () => void;
}

export default function CardsScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();
  const tabBarScroll = useTabBarScroll();

  const { data, isLoading, refetch, isRefetching } = useQuery({
    queryKey: ['cards'],
    queryFn: () => api.get<Card[]>('/api/cards'),
    retry: 1,
  });

  const cards = data ?? [];

  /*
   * What the customer owes on a reversed card withdrawal, if anything.
   *
   * Surfaced HERE, at the top of the Cards tab, because the restriction it describes blocks
   * transfers, card funding and further withdrawals — and without this the only signal was a
   * 403 on an action that worked yesterday, which reads as a bug or an accusation rather
   * than a balance to settle. The endpoint stays available while restricted, deliberately:
   * seeing the debt is the one thing the restriction must never block.
   */
  const recoveryQ = useQuery({
    queryKey: ['card-recovery'],
    queryFn: () => api.get<CardRecovery>('/api/cards/recovery'),
    retry: 1,
    // Cheap, and it must not be stale: it disappears the moment the debt is settled.
    staleTime: 15_000,
  });
  const recovery = recoveryQ.data;

  /*
   * Portfolio totals, per currency. Terminated cards are excluded: money on a
   * terminated card is not spendable, so counting it would overstate what the
   * customer actually has.
   */
  const totals = useMemo(() => {
    const live = cards.filter((c) => c.status !== 'terminated');
    const sum = (code: string) =>
      live
        .filter((c) => (c.currency ?? '').toUpperCase() === code)
        .reduce((acc, c) => acc + (typeof c.balance === 'string' ? parseFloat(c.balance) || 0 : c.balance ?? 0), 0);
    return {
      ngn: sum('NGN'),
      usd: sum('USD'),
      liveCount: live.length,
      activeCount: live.filter((c) => c.status === 'active').length,
      frozenCount: live.filter((c) => c.status === 'frozen').length,
    };
  }, [cards]);

  /*
   * Fund / Freeze / Manage all need a specific card, so they open the card
   * detail screen for the first live card — the same thing web's equivalent
   * buttons do with its carousel's active card. With no cards at all they fall
   * through to Create, because offering "Freeze" to someone with nothing to
   * freeze is a dead end.
   */
  const firstLive = cards.find((c) => c.status !== 'terminated');
  const openFirstOrCreate = () => {
    if (firstLive) router.push({ pathname: '/card-detail', params: { cardId: firstLive.cardId } });
    else router.push('/create-card');
  };

  const quickActions: QuickAction[] = [
    { icon: 'plus', label: 'Create', tint: colors.primary, onPress: () => router.push('/create-card') },
    { icon: 'arrow-down-left', label: 'Fund', tint: colors.success, onPress: openFirstOrCreate },
    { icon: 'pause-circle', label: 'Freeze', tint: '#3B82F6', onPress: openFirstOrCreate },
    { icon: 'settings', label: 'Manage', tint: colors.warning, onPress: openFirstOrCreate },
  ];

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <FlatList
        data={cards}
        keyExtractor={(c) => String(c.id)}
        renderItem={({ item }) => (
          <View style={styles.cardWrap}>
            <CardItem
              card={item}
              onPress={() =>
                // cardId (external UUID) — used for API subroutes
                router.push({ pathname: '/card-detail', params: { cardId: item.cardId } })
              }
            />
          </View>
        )}
        ListHeaderComponent={
          <View>
            {/* ── Hero ── */}
            <LinearGradient
              colors={['#232E42', '#161D2B', '#0E121C']}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
              style={[styles.hero, { paddingTop: topPad + 18 }]}
            >
              <View style={styles.heroTop}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.heroTitle}>Your Cards</Text>
                  <Text style={styles.heroSub}>Premium virtual cards</Text>
                </View>
                <TouchableOpacity
                  style={styles.newCardBtn}
                  onPress={() => router.push('/create-card')}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Create a new card"
                >
                  <Feather name="plus" size={14} color="#FFFFFF" />
                  <Text style={styles.newCardText}>New Card</Text>
                </TouchableOpacity>
              </View>

              {!isLoading && cards.length > 0 && (
                <>
                  <Text style={styles.portfolioLabel}>PORTFOLIO VALUE</Text>
                  <View style={styles.portfolioRow}>
                    <View>
                      <Text style={styles.portfolioNgn}>{formatCardAmount(totals.ngn, 'NGN')}</Text>
                      <Text style={styles.portfolioCaption}>NIGERIAN NAIRA</Text>
                    </View>
                    <View style={styles.portfolioDivider} />
                    <View>
                      <Text style={styles.portfolioUsd}>{formatCardAmount(totals.usd, 'USD')}</Text>
                      <Text style={styles.portfolioCaption}>US DOLLAR</Text>
                    </View>
                  </View>

                  <View style={styles.pillRow}>
                    <View style={styles.pill}>
                      <Feather name="credit-card" size={11} color="rgba(255,255,255,0.6)" />
                      <Text style={styles.pillText}>
                        {totals.liveCount} card{totals.liveCount === 1 ? '' : 's'}
                      </Text>
                    </View>
                    {totals.activeCount > 0 && (
                      <View style={[styles.pill, { backgroundColor: `${colors.success}22`, borderColor: `${colors.success}44` }]}>
                        <Feather name="check-circle" size={11} color={colors.success} />
                        <Text style={[styles.pillText, { color: colors.success }]}>{totals.activeCount} active</Text>
                      </View>
                    )}
                    {totals.frozenCount > 0 && (
                      <View style={[styles.pill, { backgroundColor: 'rgba(59,130,246,0.18)', borderColor: 'rgba(59,130,246,0.35)' }]}>
                        <Feather name="pause-circle" size={11} color="#60A5FA" />
                        <Text style={[styles.pillText, { color: '#93C5FD' }]}>{totals.frozenCount} frozen</Text>
                      </View>
                    )}
                  </View>
                </>
              )}
            </LinearGradient>

            {/*
              An outstanding reversed withdrawal. Above the quick actions, because two of
              them are the things it blocks.
            */}
            {recovery?.restricted ? (
              <View style={styles.recoveryWrap}>
                <Banner
                  tone="warning"
                  title={`${formatCardAmount(recovery.outstandingNgn, 'NGN')} to settle`}
                  message={
                    'A card withdrawal was reversed by the issuer after it had been paid to your wallet. ' +
                    'Outgoing payments are paused until it is settled — add money and we will recover it ' +
                    'automatically, then everything returns to normal.'
                  }
                />
              </View>
            ) : null}

            {/* ── Quick actions ── */}
            {!isLoading && cards.length > 0 && (
              <View style={styles.actionsRow}>
                {quickActions.map((a) => (
                  <TouchableOpacity
                    key={a.label}
                    style={[styles.actionItem, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}
                    onPress={a.onPress}
                    activeOpacity={0.8}
                  >
                    <View style={[styles.actionIcon, { backgroundColor: `${a.tint}1A` }]}>
                      <Feather name={a.icon} size={16} color={a.tint} />
                    </View>
                    <Text style={[styles.actionLabel, { color: colors.mutedForeground }]}>{a.label}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}
          </View>
        }
        ListEmptyComponent={
          isLoading ? (
            <ActivityIndicator style={styles.loader} color={colors.primary} />
          ) : (
            <View style={styles.empty}>
              <Feather name="credit-card" size={48} color={colors.mutedForeground} />
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>No cards yet</Text>
              <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
                Create a virtual card to shop online
              </Text>
              <TouchableOpacity
                style={[styles.createBtn, { backgroundColor: colors.primaryFill, borderRadius: colors.radius }]}
                onPress={() => router.push('/create-card')}
              >
                <Text style={styles.createBtnText}>Create Card</Text>
              </TouchableOpacity>
            </View>
          )
        }
        // The clearance belongs to the list's content, not to a sibling view. As
        // a sibling it shortened the list instead of padding it, so the last card
        // stayed underneath the absolutely-positioned tab bar.
        contentContainerStyle={{ paddingBottom: tabBarClearance }}
        refreshControl={
          <RefreshControl refreshing={isRefetching} onRefresh={refetch} tintColor={colors.primary} />
        }
        showsVerticalScrollIndicator={false}
        {...tabBarScroll}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  hero: {
    paddingHorizontal: 20,
    paddingBottom: 22,
    borderBottomLeftRadius: 28,
    borderBottomRightRadius: 28,
    gap: 16,
  },
  heroTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  heroTitle: { fontFamily: 'Outfit_700Bold', fontSize: 21, color: '#FFFFFF', letterSpacing: -0.3 },
  heroSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, color: 'rgba(255,255,255,0.55)', marginTop: 1 },
  newCardBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.12)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.18)',
  },
  newCardText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, color: '#FFFFFF' },
  portfolioLabel: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 10,
    letterSpacing: 1.4,
    color: 'rgba(255,255,255,0.4)',
  },
  portfolioRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 20, marginTop: -8 },
  portfolioNgn: { fontFamily: 'Outfit_700Bold', fontSize: 28, color: '#FFFFFF', letterSpacing: -0.5 },
  portfolioUsd: { fontFamily: 'Outfit_600SemiBold', fontSize: 20, color: 'rgba(255,255,255,0.9)' },
  portfolioDivider: { width: StyleSheet.hairlineWidth, alignSelf: 'stretch', backgroundColor: 'rgba(255,255,255,0.16)' },
  portfolioCaption: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 9.5,
    letterSpacing: 0.8,
    color: 'rgba(255,255,255,0.35)',
    marginTop: 3,
  },
  pillRow: { flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginTop: -6 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.14)',
  },
  pillText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11, color: 'rgba(255,255,255,0.75)' },
  recoveryWrap: { paddingHorizontal: 16, paddingTop: 14 },
  actionsRow: { flexDirection: 'row', gap: 10, paddingHorizontal: 20, paddingTop: 18, paddingBottom: 4 },
  actionItem: {
    flex: 1,
    alignItems: 'center',
    gap: 6,
    paddingVertical: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  actionIcon: { width: 34, height: 34, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  actionLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5 },
  cardWrap: { paddingHorizontal: 20, paddingTop: 16 },
  loader: { marginTop: 40 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 50, paddingHorizontal: 32 },
  emptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 18 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center' },
  createBtn: { marginTop: 8, paddingHorizontal: 24, paddingVertical: 12 },
  createBtnText: { fontFamily: 'Outfit_600SemiBold', fontSize: 15, color: '#fff' },
});
