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

/*
 * The quick-action list, the collapsed count and the recent-activity limit all live in
 * `lib/homeActions.ts`.
 *
 * They moved out of this file for two reasons. Services is now defined as "what Home does
 * not already offer", and a rule spanning two screens cannot live inside one of them. And
 * nothing in this file is testable — every test in this app imports pure modules, because
 * React Native's Flow-typed source defeats the test transform — so the behaviour of "first
 * four, then View more" would have had no coverage at all while it sat here.
 *
 * ## Why four, and why an expander at all
 *
 * The previous eight-tile grid was justified in a comment here on the grounds that a
 * mobile screen has less competing content than web's dashboard, so progressive disclosure
 * was unnecessary. That was wrong in the direction that matters: eight tiles is two full
 * rows above the fold, which pushed the balance and the recent payments down far enough
 * that the screen answered nobody's first question. Four is one row.
 */

function HomeScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();
  const { user, hydratedCacheAgeMs } = useAuth();
  const [refreshing, setRefreshing] = useState(false);
  /*
   * Collapsed on every visit, deliberately not remembered.
   *
   * Persisting it would mean the screen a customer opens tomorrow depends on a tap they
   * made last week and have forgotten, and the four-tile layout is the one the rest of
   * the screen is designed around.
   */
  const [actionsExpanded, setActionsExpanded] = useState(false);

  /*
   * ── A ceiling on how long "all at once" is allowed to cost ─────────────────
   *
   * The paint gate waits for the balance, the transactions and the account number so the screen
   * arrives in one piece. That is right when they are all a moment away and wrong when one
   * request has stalled: a single slow endpoint would otherwise hold a balance we already have
   * behind a grey box for as long as it takes.
   *
   * So the wait is bounded. Once the budget is spent the screen reveals whatever has arrived, and
   * every piece that has not has an honest state of its own — see REVEAL_BUDGET_MS.
   *
   * Set once, from mount, and never reset: it measures this visit, not the current request. A
   * timer that restarted on refetch could hold the skeleton open indefinitely on a poll.
   */
  const [waitedPastBudget, setWaitedPastBudget] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaitedPastBudget(true), REVEAL_BUDGET_MS);
    return () => clearTimeout(timer);
  }, []);

  /*
   * ── One aggregated read, from the declared spec ────────────────────────────
   *
   * `useQueries` over `DASHBOARD_QUERIES` rather than three hand-written `useQuery` calls.
   *
   * The concurrency was never the problem — none of these carried an `enabled` gate, so React
   * Query already fired them together. What WAS a problem is that the keys and endpoints lived
   * here, in a screen, while `prefetchDashboard` needed the identical keys to warm the cache
   * during the launch reveal. Two lists that must match exactly, in two files, is a drift
   * waiting to happen: a prefetch against `['wallet']` warms nothing if the screen later asks
   * for `['wallet', userId]`.
   *
   * Reading both from `lib/dashboardQueries.ts` makes that impossible, and
   * `dashboardPrefetchParity.test.ts` asserts it.
   */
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

  /*
   * The account number comes from `virtual_accounts` via `GET /api/virtual-account`,
   * NOT from the wallet row and not from the user record. This screen used to read
   * `walletQ.data?.virtualAccount?.accountNumber || user?.accountNumber` — two fields
   * that do not exist in the API response or the database — so the balance card was
   * handed `undefined` for every customer and always rendered the "Verify" pill.
   * See hooks/useAccountNumber.ts for the full account of that bug.
   */
  const account = useAccountNumber();
  const queryClient = useQueryClient();

  /*
   * Provisioning is user-initiated by design: the automatic attempt after identity
   * verification happens outside that transaction, so it can fail without
   * un-verifying anyone, and nothing retries it in the background. Web has offered
   * this button for a while; mobile had no way to trigger it except by wandering
   * into Add Money, which called the endpoint as a silent side effect.
   */
  const resolveAccount = useMutation({
    mutationFn: () => api.post<VirtualAccountInfo>('/api/virtual-account/create', {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ONBOARDING_STATUS_KEY });
      queryClient.invalidateQueries({ queryKey: VIRTUAL_ACCOUNT_KEY });
    },
    onError: (err: unknown) => {
      /*
       * Route on the code rather than echoing a sentence with nothing to press.
       * KYC_TIER_REQUIRED and ONBOARDING_INCOMPLETE are both "go and finish
       * something", and the destination differs.
       */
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

  /*
   * The bell badge count comes from `notifQ` above — a dedicated count endpoint, not the
   * fifty-row notification list this used to page through purely to count the unread ones.
   * It is also more correct than counting a page was: past fifty unread the old badge
   * silently capped at the page size.
   */
  const unread = notifQ.data?.count ?? 0;

  /*
   * ── One paint decision for the whole screen ────────────────────────────────
   *
   * Replaces four independently-timed reveals — a grey box on `walletQ.isLoading`, five bars
   * on `txQ.isLoading`, a banner that rendered null then injected 150px, and an account number
   * that appeared inside an already-drawn card two round trips later. Each landed at a
   * different moment and the ones with no placeholder moved everything below them.
   *
   * See lib/dashboardState.ts for why this is not simply `isPending || isPending`.
   */
  const showSkeleton = shouldShowDashboardSkeleton({
    wallet: { hasData: walletQ.data !== undefined, isPending: walletQ.isPending, isError: walletQ.isError },
    transactions: { hasData: txQ.data !== undefined, isPending: txQ.isPending, isError: txQ.isError },
    /*
     * The account number is part of the same reveal now. It was the last piece still arriving on
     * its own schedule, and the way it arrived was the worst of the four: not an empty box
     * filling in, but a card that had already been drawn changing what it said — a "Verify" pill
     * for a beat, replaced by a NUBAN.
     */
    account: account.facts,
    /*
     * A returning customer's figures are already on hand from the disk snapshot. Covering them
     * with a skeleton to wait for one straggler would make the cache worse than not having it.
     */
    hydrated: hydratedCacheAgeMs !== null,
    waitedPastBudget,
  });

  /*
   * Whether to hold the banner's slot open while the skeleton is up.
   *
   * Read through the SAME spec `PromoBanner` fetches with, so the two share one cache entry and
   * this costs no request. Without it the skeleton reserves nothing, the content pass then
   * reserves 150px, and the piecemeal reveal comes back in the one place it was worst.
   */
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

  /*
   * A figure the card can state honestly.
   *
   * This was `balance={walletQ.data?.balance ?? 0}` — so a failed wallet request rendered
   * **₦0.00 as a fact**, which to a customer with money on a bad connection is
   * indistinguishable from having been emptied. "We could not load this" and "you have
   * nothing" are opposite claims and the screen had no way to say the first.
   *
   * `hydratedFromDisk` is true when the value on screen predates this session, which is what
   * lets the card show a remembered balance immediately AND admit it is confirming it.
   */
  const balance = resolveBalance({
    balance: walletQ.data?.balance,
    isPending: walletQ.isPending,
    isError: walletQ.isError,
    /*
     * ── "Last updated 7 hours ago" THAT WOULD NOT GO AWAY ──────────────────
     *
     * This was `hydratedCacheAgeMs !== null`, and `hydratedCacheAgeMs` is captured once when the
     * disk snapshot is rehydrated and never cleared. So it stayed true for the whole session, and
     * `stale` is `hydratedFromDisk && revalidating` — which meant EVERY subsequent refetch, including
     * a deliberate pull-to-refresh and now the 5-second poll, re-lit the "remembered figure" label
     * and printed the ORIGINAL hydration age. Refreshing a seven-hour-old cache showed
     * "Last updated 7 hours ago · updating…" and refreshing again showed exactly the same thing,
     * for ever.
     *
     * The label was not merely ugly, it was FALSE: after the first confirmation the number on screen
     * came from the network seconds ago, not from a seven-hour-old snapshot. On a screen whose whole
     * job is to state a balance honestly, that is the worst kind of copy to leave wrong.
     *
     * `isFetchedAfterMount` is the precise signal: it is false only until this screen's own fetch
     * lands. So the label appears during the first confirming refetch of the session — which is what
     * it was designed for — and never again.
     */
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
      {/*
        Header — mirrors web's Layout.tsx home header exactly (avatar LEFT →
        greeting, Support + Bell RIGHT). Previously: no avatar at all, and the
        right side had Fin(zap)/Bell/Settings-gear — none of which is web's
        pattern. Web's header never shows a Settings gear anywhere (on any
        page); Settings is reached via the avatar -> /account hub ->
        Preferences -> "App preferences".

        Fin is still not a header icon, but the reason changed: it used to be
        "Fin belongs to Money", and Fin now has its own tab in the bar below.
        A header button would be a second route to a destination that is
        already one tap away on every screen.
      */}
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => router.push('/account')}
          accessibilityRole="button"
          accessibilityLabel="My account"
        >
          <Avatar url={user?.profileImageUrl} size={40} fallback={initials(user ?? {})} radius={12} />
        </TouchableOpacity>
        {/*
          `minWidth: 0` so a long first name truncates instead of shoving the two action
          buttons off the right edge — `flex: 1` alone does not stop a text child forcing
          its parent wider than the row.
        */}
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
          {/*
            Both header actions are now 40×40 surfaced circles rather than bare 36×36
            glyphs. Two reasons: 36 is under the 44pt minimum touch target, and an
            unsurfaced icon beside another unsurfaced icon does not read as a button at
            all — the `hitSlop` extends the tappable area past the visible circle so the
            target clears the minimum without the chrome growing.
          */}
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
        /*
         * Everything below the header, at once, with the real geometry. One transition
         * instead of four, and nothing moves when the data lands — see
         * components/DashboardSkeleton.tsx.
         *
         * The header itself is deliberately outside this: `user` is already populated by the
         * time the screen mounts (the redirect required it), so the greeting and avatar are
         * real content on the very first frame and skeletoning them would be a downgrade.
         */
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

            {/*
              Quick services — one row of four, expanding to all eight on request.

              ── The expander moved INTO the heading ────────────────────────────────
              It used to sit under the grid as a centred coral "View more (4)" with a chevron.
              Reported as not making sense there, and it does not: a centred link in the middle of
              the page belongs to nothing. It reads as a page-level action rather than as this
              section's, and it landed directly above the promo banner, so the two competed for the
              same glance at the same width.

              Every other list on this screen puts its "show me the rest" affordance in its heading,
              and the customer has already learnt that pattern one section down — "Recent activity"
              with "See all" on the right. So this section is given the same header, and reuses the
              same `sectionHeader`/`sectionTitle`/`seeAll` styles rather than a second set that
              could drift from them.

              It still EXPANDS IN PLACE rather than navigating, which is the one way it differs from
              the activity header. There is no "all services" screen for it to open: the hidden four
              are shortcuts to destinations that each already have their own door — the Send Money
              button on the card above, the Cards tab, and Subscriptions and Pulse Vault as rows in
              Services — so a screen listing them would be a worse copy of this grid. Nothing here
              is a customer's only route to anything.

              The count left the label with the chevron, because "See all" beside a visible row of
              four already implies more. It is kept in the accessibility label, where the number is
              genuinely useful and costs no space.
            */}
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
            {/*
              A raised NEUTRAL surface with a vibrant icon on it — not a tint of the
              icon's own colour.

              This was `backgroundColor: ${colors.primary}18` — the coral at 9% alpha —
              with a `colors.primary` glyph on top. Hue on its own hue: on the dark theme
              9% coral over #0F1115 resolves to a near-black maroon and the coral icon
              sits on a ground that is the same colour it is, which is what "muddy" was.
              There was no separation to see the shape by.

              The ground is now the card surface with a hairline edge, so it reads as a
              distinct tappable card, and the glyph keeps the brand coral at FULL strength
              against it. Contrast comes from separating ground and figure rather than from
              shouting.
            */}
            <View
              style={[
                styles.actionIcon,
                { backgroundColor: colors.card, borderColor: colors.border },
              ]}
            >
              <Feather name={a.icon as keyof typeof Feather.glyphMap} size={23} color={colors.primary} />
            </View>
            {/*
              Two lines allowed, with the space for both always reserved.
              At `width: '25%'` a 12pt label has roughly 11 characters before it
              truncates, so "Subscriptions" would have rendered as
              "Subscription…". Reserving the second line on EVERY tile is what
              keeps the two rows aligned — letting only the long one grow would
              push its neighbours' labels out of line.
            */}
            {/*
              `maxFontSizeMultiplier` is what stops the system font setting undoing
              the fix above.

              `allowFontScaling` defaults to TRUE, and Android offers font scales well
              past 1.3x. At 1.3x an 11pt label renders at 14.3pt — WIDER than the 12pt
              that produced the original orphaned "s" — so a customer who had enlarged
              their system font silently got the bug back, and they are precisely the
              customers most likely to be affected by it.

              1.15 is measured, not chosen by eye: it is the largest cap at which every
              label still fits one line in a 25%-width tile on a 360dp screen. See
              lib/__tests__/quickActionLabels.test.ts, which computes the advance widths
              from the shipped TTF.

              Capping is a real accessibility cost and the lesser one: the label stops
              growing, but it stays a word. Each tile also carries an icon, and body
              text elsewhere in the app is untouched.
            */}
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

            {/*
              Admin-posted promo banners. `PromoBanner` reserves its 150px slot while loading
              and collapses only once it knows there is no campaign.
            */}
            <PromoBanner />
          </View>

          {/*
            Keep the optional update notice outside the balance → services → banner sequence so
            it cannot split the primary dashboard sections when an update is ready.
          */}
          <UpdateReadyNotice />

      {/*
        No referral card here.
        
        One was added on the reasoning that the code was otherwise buried in Services →
        Referrals. But the home screen is where somebody goes to check a balance or make
        a payment, and a promotional card between the quick actions and the recent
        activity pushes the thing they came for further down the page. The code lives on
        its own screen, reachable from Services, which is where a customer looks when
        they are actually trying to refer somebody.
      */}

      {/* Transactions */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Recent activity</Text>
          <TouchableOpacity onPress={() => router.push('/transactions')}>
            <Text style={[styles.seeAll, { color: colors.primary }]}>See all</Text>
          </TouchableOpacity>
        </View>

        {/*
          No per-section loading branch any more.
          
          `txQ.isLoading` used to draw five grey bars here on its own schedule, which is one of
          the four independent reveals that made the screen assemble in pieces. Reaching this
          code at all now means the paint gate was satisfied — and the gate waits for the
          transactions to have ANSWERED, so "still in flight" is no longer a state this branch
          can be reached in.
          
          What is left is the case the gate deliberately does not hold for: they answered with a
          failure. That used to render `null`, which put a real "Recent activity" heading above
          nothing at all — indistinguishable from an account with no transactions, for a customer
          who may have plenty. Same distinction the balance card draws, and the same reason: "we
          could not load this" and "there is nothing here" are opposite claims.
        */}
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
  /*
   * Explicit line heights on both, so the two-line block has a predictable height and
   * sits on the same optical centre as the 40px avatar and the 40px action buttons.
   *
   * Without them each line used the font's own default leading — Outfit at 22pt reports a
   * tall ascent — so the greeting and the name were pushed apart at the top and crowded at
   * the bottom, and the whole block sat a couple of pixels below the avatar's centre. That
   * is the "cramped" and the misalignment: 17 + 27 = 44, centred against 40, is stable.
   */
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
  /*
   * No horizontal padding, which buys 4px of label width per tile.
   *
   * The padding was not creating the visual gap between neighbouring labels — the text
   * is centre-aligned, so that gap is `tileWidth - textWidth` either way. All the
   * padding did was shrink the box the label had to wrap inside, which is the thing in
   * short supply. Removing it takes the usable width at 360dp from 76px to 80px and
   * changes nothing about the appearance of the grid.
   */
  actionItem: { alignItems: 'center', gap: 8, width: '25%' },
  /*
   * The icon card. `borderRadius` and the hairline edge live HERE rather than inline at
   * the call site, so every tile is identical by construction — the radius used to be set
   * inline next to the alpha-tinted background, which is how the two drifted apart from
   * the rest of the app's surfaces.
   *
   * Width and height stay 56: `lib/__tests__/quickActionLabels.test.ts` measures the label
   * against a 25%-wide tile with zero inner padding, and the icon must not be what pushes
   * the tile wider than that.
   */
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
    /*
     * 10pt, down from 12, so the longest label fits on ONE line — including when the
     * customer has enlarged their system font.
     *
     * "Subscriptions" is thirteen characters and a single word, so it cannot break at a
     * sensible point: at 12pt in a 25%-width tile it wrapped to "Subscription" + a lone
     * "s" on the second line, which reads as a rendering fault rather than a label. A
     * single word cannot be hyphenated by React Native, and shortening it would change
     * the product's wording, so the text is made to fit instead.
     *
     * These numbers are MEASURED, not judged by eye. The first attempt at this fix used
     * 11pt with a comment claiming it "buys about two characters, which is enough" —
     * which was true at the default font scale and false as soon as the system font
     * multiplier was taken into account. `lib/__tests__/quickActionLabels.test.ts`
     * computes every label's advance width from the shipped TTF, and at 360dp:
     *
     *   11pt uncapped   → 71.7px in 80px. Fits, but any scaling breaks it.
     *   11pt at 1.15x   → 82.6px in 80px. WRAPS.
     *   10pt at 1.15x   → 75.0px in 80px. Fits, with 5px of margin.
     *
     * So 10pt is what allows the label to survive accessibility scaling at all. Two
     * points smaller than the original is a real cost, paid to keep a word intact and
     * still scalable; the icon above each label carries the meaning too.
     *
     * The two-line reservation stays: it keeps the rows aligned and is the fallback if a
     * longer label is ever added. It is no longer the expected rendering.
     */
    fontSize: 10,
    // Slightly tighter tracking, for the same reason and worth roughly another character.
    letterSpacing: -0.1,
    textAlign: 'center',
    lineHeight: 14,
    // Room for two lines on every tile, so a long label does not knock its
    // neighbours out of alignment. See the comment at the call site.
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
export default function HomeScreenRoute() {
  return <HomeScreen key={useScreenInstance('/')} />;
}
