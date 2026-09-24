import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  FlatList,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { api, ApiError } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';
import {
  ONBOARDING_STATUS_KEY,
  VIRTUAL_ACCOUNT_KEY,
  useAccountNumber,
  type VirtualAccountInfo,
} from '@/hooks/useAccountNumber';
import { BalanceCard } from '@/components/BalanceCard';
import { DashboardSkeleton } from '@/components/DashboardSkeleton';
import { PromoBanner } from '@/components/PromoBanner';
import { UpdateReadyNotice } from '@/components/UpdateReadyNotice';
import { DASHBOARD_QUERIES } from '@/lib/dashboardQueries';
import {
  describeCacheAge,
  live,
  resolveBalance,
  REVEAL_BUDGET_MS,
  shouldReserveBannerSlot,
  shouldShowDashboardSkeleton,
} from '@/lib/dashboardState';
import { Avatar } from '@/components/Avatar';
import { TransactionItem } from '@/components/TransactionItem';
import { unreadCount, type InboxNotification } from '@/lib/notificationsLogic';
import { initials } from '@/lib/profileLogic';
import {
  HOME_RECENT_TX_COUNT,
  hasHiddenQuickActions,
  hiddenQuickActionCount,
  visibleQuickActions,
} from '@/lib/homeActions';
import type { Transaction, Wallet } from '@/lib/types';
import { useScreenInstance } from '@/hooks/useScreenInstance';

function HomeScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();
  const { user, hydratedCacheAgeMs } = useAuth();
  const [refreshing, setRefreshing] = useState(false);
  const [actionsExpanded, setActionsExpanded] = useState(false);

  const [waitedPastBudget, setWaitedPastBudget] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaitedPastBudget(true), REVEAL_BUDGET_MS);
    return () => clearTimeout(timer);
  }, []);

  const [walletQ, txQ, notifQ] = useQueries({
    queries: [
      {
        queryKey: [...DASHBOARD_QUERIES.wallet.key],
        queryFn: () => api.get<Wallet>(DASHBOARD_QUERIES.wallet.path),
        staleTime: DASHBOARD_QUERIES.wallet.staleTime,
        retry: 1,
        notifyOnChangeProps: ['data', 'isPending', 'isError', 'isFetchedAfterMount'],
        ...live(DASHBOARD_QUERIES.wallet.liveIntervalMs),
      },
      {
        queryKey: [...DASHBOARD_QUERIES.transactions.key],
        queryFn: () => api.get<Transaction[]>(DASHBOARD_QUERIES.transactions.path),
        staleTime: DASHBOARD_QUERIES.transactions.staleTime,
        retry: 1,
        ...live(DASHBOARD_QUERIES.transactions.liveIntervalMs),
      },
      {
        queryKey: [...DASHBOARD_QUERIES.unreadCount.key],
        queryFn: () => api.get<{ count: number }>(DASHBOARD_QUERIES.unreadCount.path),
        staleTime: DASHBOARD_QUERIES.unreadCount.staleTime,
        retry: 1,
        ...live(DASHBOARD_QUERIES.unreadCount.liveIntervalMs),
      },
    ],
  });

  const account = useAccountNumber();
  const queryClient = useQueryClient();

  const resolveAccount = useMutation({
    mutationFn: () => api.post<VirtualAccountInfo>('/api/virtual-account/create', {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ONBOARDING_STATUS_KEY });
      queryClient.invalidateQueries({ queryKey: VIRTUAL_ACCOUNT_KEY });
    },
    onError: (err: unknown) => {
      const code = err instanceof ApiError ? err.code : undefined;
      if (code === 'KYC_TIER_REQUIRED' || code === 'BVN_MISSING') {
        router.push('/kyc');
        return;
      }
      if (code === 'ONBOARDING_INCOMPLETE') {
        router.push('/onboarding/profile');
        return;
      }
      Alert.alert('Could not create your account number', toUserMessage(err, 'generic'));
    },
  });

  const unread = notifQ.data?.count ?? 0;

  const showSkeleton = shouldShowDashboardSkeleton({
    wallet: { hasData: walletQ.data !== undefined, isPending: walletQ.isPending, isError: walletQ.isError },
    transactions: { hasData: txQ.data !== undefined, isPending: txQ.isPending, isError: txQ.isError },
    account: account.facts,
    hydrated: hydratedCacheAgeMs !== null,
    waitedPastBudget,
  });

  const bannerQ = useQuery({
    queryKey: [...DASHBOARD_QUERIES.banners.key],
    queryFn: () => api.get<unknown[]>(DASHBOARD_QUERIES.banners.path),
    staleTime: DASHBOARD_QUERIES.banners.staleTime,
    retry: false,
    refetchInterval: false,
  });
  const reserveBanner = shouldReserveBannerSlot({
    isPending: bannerQ.isPending,
    bannerCount: bannerQ.data?.length ?? 0,
  });

  const balance = resolveBalance({
    balance: walletQ.data?.balance,
    isPending: walletQ.isPending,
    isError: walletQ.isError,
    hydratedFromDisk: hydratedCacheAgeMs !== null && !walletQ.isFetchedAfterMount,
    revalidating: walletQ.isFetching,
  });

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await Promise.all([walletQ.refetch(), txQ.refetch()]);
    setRefreshing(false);
  }, [walletQ, txQ]);

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 16 }]}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />
      }
      showsVerticalScrollIndicator={false}
    >
      {}
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => router.push('/account')}
          accessibilityRole="button"
          accessibilityLabel="My account"
        >
          <Avatar url={user?.profileImageUrl} size={40} fallback={initials(user ?? {})} radius={12} />
        </TouchableOpacity>
        {}
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text
            style={[styles.greeting, { color: colors.mutedForeground }]}
            numberOfLines={1}
            maxFontSizeMultiplier={1.2}
          >
            {getGreeting()}
          </Text>
          <Text
            style={[styles.name, { color: colors.foreground }]}
            numberOfLines={1}
            maxFontSizeMultiplier={1.2}
          >
            {user?.firstName || 'Welcome'}
          </Text>
        </View>
        <View style={styles.headerBtns}>
          {}
          <TouchableOpacity
            style={[styles.headerBtn, { backgroundColor: colors.card, borderColor: colors.border }]}
            onPress={() => router.push('/support')}
            hitSlop={6}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="PulsePay Support"
          >
            <Feather name="headphones" size={19} color={colors.foreground} />
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.headerBtn, { backgroundColor: colors.card, borderColor: colors.border }]}
            onPress={() => router.push('/notifications')}
            hitSlop={6}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel={
              unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'
            }
          >
            <Feather name="bell" size={19} color={colors.foreground} />
            {unread > 0 && (
              <View style={[styles.badge, { backgroundColor: colors.primary, borderColor: colors.background }]}>
                <Text style={styles.badgeText}>{unread > 9 ? '9+' : unread}</Text>
              </View>
            )}
          </TouchableOpacity>
        </View>
      </View>

      {showSkeleton ? (
        <DashboardSkeleton showBanner={reserveBanner} />
      ) : (
        <>
          <View style={styles.primarySections}>
            <BalanceCard
              balance={balance}
              accountNumber={account.accountNumber}
              bankName={account.bankName}
              nextAction={account.nextAction}
              onResolveAccount={() => resolveAccount.mutate()}
              resolvingAccount={resolveAccount.isPending}
              onRetryBalance={() => void walletQ.refetch()}
              lastUpdatedLabel={describeCacheAge(hydratedCacheAgeMs)}
            />

            {}
            <View>
              {hasHiddenQuickActions() && (
                <View style={styles.sectionHeader}>
                  <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
                    Quick services
                  </Text>
                  <TouchableOpacity
                    onPress={() => setActionsExpanded((v) => !v)}
                    activeOpacity={0.7}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: actionsExpanded }}
                    accessibilityLabel={
                      actionsExpanded
                        ? 'Show fewer services'
                        : `Show all services, ${hiddenQuickActionCount()} more`
                    }
                  >
                    <Text style={[styles.seeAll, { color: colors.primary }]}>
                      {actionsExpanded ? 'Show less' : 'See all'}
                    </Text>
                  </TouchableOpacity>
                </View>
              )}
              <View style={styles.actions}>
        {visibleQuickActions(actionsExpanded).map((a) => (
          <TouchableOpacity
            key={a.label}
            style={styles.actionItem}
            onPress={() => router.push(a.route as any)}
            activeOpacity={0.75}
          >
            {}
            <View
              style={[
                styles.actionIcon,
                { backgroundColor: colors.card, borderColor: colors.border },
              ]}
            >
              <Feather name={a.icon as keyof typeof Feather.glyphMap} size={23} color={colors.primary} />
            </View>
            {}
            {}
            <Text
              style={[styles.actionLabel, { color: colors.foreground }]}
              numberOfLines={2}
              maxFontSizeMultiplier={1.15}
            >
              {a.label}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

            </View>

            {}
            <PromoBanner />
          </View>

          {}
          <UpdateReadyNotice />

      {}

      {}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Recent activity</Text>
          <TouchableOpacity onPress={() => router.push('/transactions')}>
            <Text style={[styles.seeAll, { color: colors.primary }]}>See all</Text>
          </TouchableOpacity>
        </View>

        {}
        {txQ.data === undefined ? (
          <View style={styles.empty}>
            <Feather name="wifi-off" size={32} color={colors.mutedForeground} />
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
              We couldn&apos;t load your recent activity
            </Text>
            <TouchableOpacity onPress={() => void txQ.refetch()} accessibilityRole="button">
              <Text style={[styles.seeAll, { color: colors.primary }]}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : txQ.data.length === 0 ? (
          <View style={styles.empty}>
            <Feather name="inbox" size={36} color={colors.mutedForeground} />
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
              No transactions yet
            </Text>
          </View>
        ) : (
          (txQ.data ?? []).slice(0, HOME_RECENT_TX_COUNT).map((tx) => (
            <TransactionItem
              key={tx.id}
              tx={tx}
              myWalletId={walletQ.data?.id ?? null}
              onPress={() =>
                router.push({ pathname: '/transaction-detail', params: { id: String(tx.id) } })
              }
            />
          ))
        )}
      </View>

        </>
      )}

      <View style={{ height: tabBarClearance }} />
    </ScrollView>
  );
}

function getGreeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 20 },
  primarySections: { gap: 16 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  avatarFallback: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  avatarInitials: { fontFamily: 'Outfit_700Bold', fontSize: 14 },
  greeting: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 17 },
  name: { fontFamily: 'Outfit_700Bold', fontSize: 22, lineHeight: 27, letterSpacing: -0.3 },
  headerBtns: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  headerBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badge: {
    position: 'absolute',
    top: 4,
    right: 4,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 1.5,
    paddingHorizontal: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 9, color: '#fff' },
  balanceSkeleton: { height: 160 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 16 },
  actionItem: { alignItems: 'center', gap: 8, width: '25%' },
  actionIcon: {
    width: 56,
    height: 56,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionLabel: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 10,
    letterSpacing: -0.1,
    textAlign: 'center',
    lineHeight: 14,
    height: 28,
  },
  section: { gap: 4 },
  sectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingBottom: 8 },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  seeAll: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  txSkeleton: { height: 56, marginBottom: 4 },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 32 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
});

export default function HomeScreenRoute() {
  return <HomeScreen key={useScreenInstance('/')} />;
}
