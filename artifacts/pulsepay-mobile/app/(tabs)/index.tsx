import React, { useCallback, useEffect, useState } from 'react';
import {
  FlatList,
  Pressable,
  TextInput,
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
import { AppIcon } from '@/components/AppIcon';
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
import { ReducedLimitBanner } from '@/components/ReducedLimitBanner';
import { DashboardSkeleton } from '@/components/DashboardSkeleton';
import { PromoBanner } from '@/components/PromoBanner';
import { LatestCarousel } from '@/components/LatestCarousel';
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
import { useClipboardAccountSuggestion } from '@/hooks/useClipboardAccountSuggestion';
import { formatAccountForDisplay } from '@/lib/clipboardAccount';
import { MenuGroup, MenuRow } from '@/components/MenuList';
import {
  filterServices,
  HOME_SEARCH_ROWS,
  HOME_RECENT_TX_COUNT,
  hasHiddenQuickActions,
  hiddenQuickActionCount,
  visibleQuickActions,
} from '@/lib/homeActions';
import type { Transaction, Wallet } from '@/lib/types';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { appAlert } from '@/lib/appDialog';

function HomeScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();
  const { user, hydratedCacheAgeMs } = useAuth();
  const [refreshing, setRefreshing] = useState(false);
  const [actionsExpanded, setActionsExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const searching = query.trim().length > 0;
  const results = searching ? filterServices(query, HOME_SEARCH_ROWS) : [];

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

  /*
   * The account number on the clipboard, offered the moment the customer lands here.
   *
   * `current: ''` because there is no input on this screen — eligibility is decided entirely by the
   * parser and by excluding the customer's own number, which is the one they copy most often.
   */
  const clipboardAccount = useClipboardAccountSuggestion({
    current: '',
    ownAccountNumber: account.accountNumber,
  });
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
      appAlert('Could not create your account number', toUserMessage(err, 'generic'));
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

  // The cashback balance shown under the main balance; failures just hide the line.
  const cashbackQ = useQuery<{ balance: number; entries?: unknown[] }>({
    queryKey: ['cashback'],
    queryFn: () => api.get<{ balance: number; entries?: unknown[] }>('/api/cashback'),
    staleTime: 60_000,
    retry: false,
  });

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await Promise.all([walletQ.refetch(), txQ.refetch(), cashbackQ.refetch()]);
    setRefreshing(false);
  }, [walletQ, txQ, cashbackQ]);

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 16 }]}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />
      }
      showsVerticalScrollIndicator={false}
    >
      {/* Avatar, a search field, then notifications and help — the reference's header row. */}
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => router.push('/account')}
          accessibilityRole="button"
          accessibilityLabel={(user?.kycTier ?? 0) >= 1 ? 'My account, verified' : 'My account'}
        >
          <Avatar url={user?.profileImageUrl} size={44} fallback={initials(user ?? {})} radius={22} />
          {/* A verified tick once identity (BVN, Tier 1+) is confirmed, as banking apps show. */}
          {(user?.kycTier ?? 0) >= 1 ? (
            <View
              style={[styles.verifiedTick, { backgroundColor: colors.primaryFill, borderColor: colors.background }]}
              testID="home-verified-tick"
              accessibilityLabel="Verified"
            >
              <Feather name="check" size={9} color="#FFFFFF" />
            </View>
          ) : null}
        </TouchableOpacity>
        <View style={[styles.search, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Feather name="search" size={17} color={colors.mutedForeground} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search"
            placeholderTextColor={colors.mutedForeground}
            style={[styles.searchInput, { color: colors.foreground }]}
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            accessibilityLabel="Search PulsePay"
            testID="home-search"
          />
          {query.length > 0 ? (
            <TouchableOpacity onPress={() => setQuery('')} hitSlop={8} accessibilityLabel="Clear search">
              <Feather name="x" size={16} color={colors.mutedForeground} />
            </TouchableOpacity>
          ) : null}
        </View>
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
            <View style={[styles.badge, { backgroundColor: colors.primary, borderColor: colors.card }]}>
              <Text style={styles.badgeText}>{unread > 9 ? '9+' : unread}</Text>
            </View>
          )}
        </TouchableOpacity>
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
      </View>

      {/*
        Searching replaces the dashboard with results from everywhere in the app (every Services
        tile and every account screen), and clearing the field brings the dashboard back.
      */}
      {searching ? (
        <View style={styles.results}>
          {results.length === 0 ? (
            <Text style={[styles.emptyText, styles.noResults, { color: colors.mutedForeground }]}>
              Nothing matches &ldquo;{query.trim()}&rdquo;. Try a word like airtime, limit or help.
            </Text>
          ) : (
            <MenuGroup testID="home-search-results">
              {results.map((r, i) => (
                <MenuRow
                  key={r.route}
                  icon={r.icon as keyof typeof Feather.glyphMap}
                  label={r.label}
                  description={r.section}
                  onPress={() => {
                    setQuery('');
                    router.push(r.route as any);
                  }}
                  last={i === results.length - 1}
                />
              ))}
            </MenuGroup>
          )}
        </View>
      ) : showSkeleton ? (
        <DashboardSkeleton showBanner={reserveBanner} />
      ) : (
        <>
          <View style={styles.primarySections}>
            <BalanceCard
              balance={balance}
              accountNumber={account.accountNumber}
              nextAction={account.nextAction}
              onResolveAccount={() => resolveAccount.mutate()}
              resolvingAccount={resolveAccount.isPending}
              onRetryBalance={() => void walletQ.refetch()}
              lastUpdatedLabel={describeCacheAge(hydratedCacheAgeMs)}
              updatedAt={walletQ.dataUpdatedAt}
              onRefresh={() => void onRefresh()}
              refreshing={refreshing}
              cashback={cashbackQ.data?.balance ?? null}
              onOpenCashback={() => router.push('/cashback')}
            />

            <ReducedLimitBanner />

            {/*
              "I copied a number, I opened the app" — answered here rather than only on the transfer
              screen, because opening the app IS the moment somebody acts on a number they were sent.

              This is a shortcut into the transfer flow, not a transfer. Tapping it opens the send
              screen with the number filled, where the name lookup confirms who owns it before
              anything can move — the same steps as typing it by hand, minus the typing.

              Never the customer's own account number: see lib/clipboardAccount.ts.
            */}
            {clipboardAccount.suggestion ? (
              <View
                style={[
                  styles.pasteCard,
                  { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius },
                ]}
              >
                <Pressable
                  onPress={() => {
                    const acct = clipboardAccount.suggestion!;
                    clipboardAccount.accept();
                    router.push({ pathname: '/send-external', params: { account: acct } });
                  }}
                  style={styles.pasteTap}
                  accessibilityRole="button"
                  accessibilityLabel={`Send money to copied account number ${formatAccountForDisplay(clipboardAccount.suggestion)}`}
                  testID="home-clipboard-suggestion"
                >
                  {/*
                    A bare glyph at full brand strength, not a tinted circle. `dashboardContrast`
                    forbids tinting an icon surface with the icon's own colour on this screen — it
                    washes out on one of the two themes — and a convenience row does not need the
                    extra weight of a surface anyway.
                  */}
                  <Feather name="clipboard" size={18} color={colors.primary} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[styles.pasteTitle, { color: colors.foreground }]} numberOfLines={1}>
                      Send to {formatAccountForDisplay(clipboardAccount.suggestion)}
                    </Text>
                    <Text style={[styles.pasteSub, { color: colors.mutedForeground }]} numberOfLines={1}>
                      From your clipboard. We'll confirm the name first.
                    </Text>
                  </View>
                  <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
                </Pressable>
                <Pressable
                  onPress={clipboardAccount.dismiss}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel="Dismiss the copied account number"
                  testID="home-clipboard-dismiss"
                >
                  <Feather name="x" size={16} color={colors.mutedForeground} />
                </Pressable>
              </View>
            ) : null}

            <View>
              <View style={styles.sectionHeader}>
                <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Quick Access</Text>
                {hasHiddenQuickActions() && (
                  <TouchableOpacity
                    onPress={() => setActionsExpanded((v) => !v)}
                    activeOpacity={0.7}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: actionsExpanded }}
                    accessibilityLabel={
                      actionsExpanded
                        ? 'Show fewer services'
                        : `Show all services, ${hiddenQuickActionCount()} more`
                    }
                  >
                    <Text style={[styles.sectionAction, { color: colors.foreground }]}>
                      {actionsExpanded ? 'Show less' : 'See all'}
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
              {/*
                Four square tiles to a row. Each tile is a quarter of the row with no padding of its
                own; the card inside it is inset by 3 on each side, which is the 6px gutter that
                quickActionLabels.test measures "Subscriptions" against.
              */}
              <View style={styles.actions}>
                {visibleQuickActions(actionsExpanded).map((a) => (
                  <TouchableOpacity
                    key={a.label}
                    style={styles.actionItem}
                    onPress={() => router.push(a.route as any)}
                    activeOpacity={0.75}
                    accessibilityRole="button"
                    accessibilityLabel={a.label}
                  >
                    <View
                      style={[
                        styles.actionTile,
                        { backgroundColor: colors.card, borderColor: colors.border },
                      ]}
                    >
                      <AppIcon name={a.icon as keyof typeof Feather.glyphMap} size={22} color={colors.foreground} />
                      <Text
                        style={[styles.actionLabel, { color: colors.foreground }]}
                        numberOfLines={1}
                        maxFontSizeMultiplier={1.15}
                      >
                        {a.label}
                      </Text>
                    </View>
                  </TouchableOpacity>
                ))}
              </View>
            </View>

            {}
            <PromoBanner />
            <LatestCarousel />
          </View>

          {}

      {}

      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Transactions</Text>
          <TouchableOpacity onPress={() => router.push('/transactions')} hitSlop={8} accessibilityRole="button">
            <Text style={[styles.sectionAction, { color: colors.foreground }]}>View All</Text>
          </TouchableOpacity>
        </View>

        <View style={[styles.group, { backgroundColor: colors.card, borderColor: colors.border }]}>
          {txQ.data === undefined ? (
            <View style={styles.empty}>
              <Feather name="wifi-off" size={28} color={colors.mutedForeground} />
              <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
                We couldn&apos;t load your recent activity
              </Text>
              <TouchableOpacity onPress={() => void txQ.refetch()} accessibilityRole="button">
                <Text style={[styles.seeAll, { color: colors.primary }]}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : txQ.data.length === 0 ? (
            <View style={styles.empty}>
              <Feather name="inbox" size={30} color={colors.mutedForeground} />
              <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
                No transactions yet
              </Text>
            </View>
          ) : (
            (txQ.data ?? []).slice(0, HOME_RECENT_TX_COUNT).map((tx, i, shown) => (
              <TransactionItem
                key={tx.id}
                tx={tx}
                myWalletId={walletQ.data?.id ?? null}
                inset
                last={i === shown.length - 1}
                onPress={() =>
                  router.push({ pathname: '/transaction-detail', params: { id: String(tx.id) } })
                }
              />
            ))
          )}
        </View>
      </View>

        </>
      )}

      <View style={{ height: tabBarClearance }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  verifiedTick: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 17,
    height: 17,
    borderRadius: 9,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  flex: { flex: 1 },
  content: { paddingHorizontal: 16, gap: 24 },
  primarySections: { gap: 20 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  search: {
    flex: 1,
    minWidth: 0,
    height: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
  },
  searchInput: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, paddingVertical: 0 },
  results: { gap: 12 },
  noResults: { textAlign: 'center', paddingVertical: 24, lineHeight: 20 },
  headerBtn: {
    width: 44,
    height: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badge: {
    position: 'absolute',
    top: 6,
    right: 6,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 1.5,
    paddingHorizontal: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 9, color: '#fff' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 6, marginHorizontal: -3 },
  actionItem: { width: '25%' },
  actionTile: {
    marginHorizontal: 3,
    aspectRatio: 1.05,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  actionLabel: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 10,
    letterSpacing: 0,
    textAlign: 'center',
  },
  section: { gap: 0 },
  sectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingBottom: 12 },
  group: { borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  /*
   * The clipboard shortcut, directly under the balance.
   *
   * A card rather than a bare row, because on the home screen it has to read as an offer worth
   * noticing — but no accent fill, because it is a convenience and must not compete with the balance
   * or with anything that reports the customer's money.
   */
  pasteCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  pasteTap: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 40 },
  pasteTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  pasteSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: 1 },

  sectionTitle: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 16 },
  sectionAction: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14 },
  seeAll: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 28 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
});

export default function HomeScreenRoute() {
  return <HomeScreen key={useScreenInstance('/')} />;
}
