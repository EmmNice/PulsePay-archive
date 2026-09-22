/**
 * Support centre.
 *
 * ## The shape this screen has, and why
 *
 * Modelled on the reference the customer asked for — a support *centre*, not a
 * ticket inbox. Top to bottom:
 *
 *   1. a title header ("Support center" / "Here for you, 24/7") with the account avatar
 *      top-right, so the customer can jump to their profile from here. It was briefly removed
 *      and then restored on request — see the note at the header itself;
 *   2. the admin-posted notice (`PromoBanner placement="support"`) — a maintenance
 *      or incident banner an operator publishes with no app release, rendering
 *      NOTHING when there is nothing active;
 *   3. a grid of topics as short text labels. Tapping one opens a case already
 *      classified into that category. The categories are the server taxonomy, so a
 *      new one needs no release; the last tile is "More", which opens the report
 *      form on no preset;
 *   4. "My feedback" — the customer's own cases, most-recent first, an open one
 *      carrying a coral dot. A case is a record you follow, so this is a short
 *      preview with a More toggle rather than a second full-screen list;
 *   5. "Help you may need" — a distinct panel of common TASKS grouped under Hot
 *      issues / Transaction / Account tabs. These route to the screen that
 *      completes the task (raise your limit, change your number) rather than into a
 *      report form, and the grouping lives in `lib/supportQuickHelp.ts`;
 *   6. a persistent "Live chat" button, pinned to the bottom so the way to reach a
 *      person never moves as the rest of the screen scrolls.
 *
 * ## What it deliberately is NOT
 *
 * No search box and no invented FAQ answers: there is no knowledge base behind this
 * screen, and writing one into the app would be fabricating answers that nothing
 * keeps true. The topic grid and the task panel are the honest halves — one opens a
 * tracked case, the other opens the screen that already does the thing.
 *
 * No "Office address" row anywhere (see `lib/supportQuickHelp.ts`): PulsePay has no
 * branch to walk into, so publishing one invites a wasted journey. Live chat is the
 * way in.
 *
 * The engine is credited once, at the foot of the screen, as "Powered by
 * PulseAssist" — the rule set out in pulsepay-web/src/__tests__/support-brand.test.ts.
 * "PulsePay Support" is the product a customer talks to; PulseAssist is only ever a
 * credit and appears nowhere else in the copy.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { SUPPORT_CATEGORIES, bannerQuerySpec } from '@/lib/dashboardQueries';
import { useManualRefresh } from '@/lib/useManualRefresh';
import {
  REVEAL_BUDGET_MS,
  shouldHoldForOnePaint,
  shouldReserveBannerSlot,
} from '@/lib/dashboardState';
import Animated, { FadeIn, LinearTransition } from 'react-native-reanimated';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { PromoBanner } from '@/components/PromoBanner';
import { SupportSkeleton } from '@/components/SupportSkeleton';
import { Avatar } from '@/components/Avatar';
import { useAuth } from '@/context/AuthContext';
import { initials } from '@/lib/profileLogic';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api, formatDate } from '@/lib/api';
import {
  partitionTickets,
  type SupportCategory,
  type SupportTicket,
} from '@/lib/supportLogic';
import { categoryIcon } from '@/lib/supportCategoryIcons';
import {
  QUICK_HELP_TABS,
  quickHelpFor,
  type QuickHelpGroup,
} from '@/lib/supportQuickHelp';

/**
 * How many topic tiles precede the "More" tile.
 *
 * Eight, for a THREE-across grid: 8 + More fills three rows exactly with no ragged
 * last row. It was seven for a four-across grid, and four-across is what made
 * "Verification (KYC)" wrap across three lines — a 23%-wide tile is about 65px of
 * usable width, which cannot hold a twelve-character word at a legible size. Three
 * across gives ~93px and the same labels fit on one or two comfortable lines.
 */
const TOPIC_LIMIT = 8;
export default function SupportHomeScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user } = useAuth();
  const [helpTab, setHelpTab] = useState<QuickHelpGroup>('hot');
  const [expandedHelp, setExpandedHelp] = useState<string | null>(null);

  const { data, isLoading, isPending, isError, refetch } = useQuery({
    queryKey: ['support', 'tickets'],
    queryFn: () => api.get<{ tickets: SupportTicket[] }>('/api/support/tickets'),
    retry: 1,
    /*
     * An agent can change a case's status at any moment, and this list is where the customer
     * looks to see it. Without a poll it showed whatever the 30-second global staleTime had
     * cached and then never moved while somebody sat here waiting — most of the reported
     * "Under review doesn't show on the app". 20 seconds, matching the detail screen, so the
     * two cannot disagree about the same case.
     */
    refetchInterval: 20_000,
  });

  /*
   * The same taxonomy the report form uses, cached for an hour and served from the server so a
   * new category does not need an app release.
   */
  const taxonomyQ = useQuery({
    /*
     * Key, path and staleness all come from the shared spec.
     *
     * The key is what `isPersistableKey` matches against, so a hardcoded copy here that drifted
     * from the allowlist would silently stop this screen persisting — and the failure would be
     * invisible: everything still works, just slowly, exactly as it did before. Reading the spec
     * means the screen and the allowlist cannot disagree.
     */
    queryKey: [...SUPPORT_CATEGORIES.key],
    queryFn: () => api.get<{ categories: SupportCategory[] }>(SUPPORT_CATEGORIES.path),
    staleTime: SUPPORT_CATEGORIES.staleTime,
    retry: 1,
  });

  /*
   * ── THE NOTICE BANNER, READ HERE AS WELL AS BY THE COMPONENT ───────────────────────────────────
   *
   * Not to render it — `PromoBanner` still does that. This is so the paint gate below can hold the
   * banner's slot open under exactly the conditions the component will reserve it under a moment
   * later, which is the same reason the dashboard runs its own copy of this query.
   *
   * Both go through `bannerQuerySpec`, so there is one cache entry and one request. A hand-written
   * second copy that drifted on the key or the staleTime would give the screen and the component
   * separate entries: the gate would wait on one response while the banner drew from another, and the
   * shift the reservation exists to prevent would come back with an extra request behind it.
   */
  const bannerSpec = bannerQuerySpec('support');
  const bannerQ = useQuery({
    queryKey: [...bannerSpec.key],
    queryFn: () => api.get<unknown[]>(bannerSpec.path),
    staleTime: bannerSpec.staleTime,
    retry: bannerSpec.retry,
    // This observer only holds the paint-gate slot. Inheriting the global interval
    // would keep the shared support banner query polling behind PromoBanner's back.
    refetchInterval: false,
  });

  /*
   * ── A CEILING ON HOW LONG "ALL AT ONCE" MAY COST ──────────────────────────────────────────────
   *
   * Set once, from mount, and never reset — it measures this visit, not the current request. A timer
   * that restarted on refetch could hold the skeleton open indefinitely on the 20-second poll.
   *
   * Waiting for all three sections is right when all three are a moment away and wrong when one has
   * stalled. Past the budget the screen reveals whatever has arrived and every section that has not
   * shows its own honest state: the taxonomy its spinner, the cases their retry card, the banner
   * nothing at all.
   */
  const [waitedPastBudget, setWaitedPastBudget] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaitedPastBudget(true), REVEAL_BUDGET_MS);
    return () => clearTimeout(timer);
  }, []);

  /*
   * ── ONE PAINT, NOT THREE ──────────────────────────────────────────────────────────────────────
   *
   * All three server-driven sections, or the gate is decoration — a section left out still arrives on
   * its own afterwards, which is the reported defect. See `shouldHoldForOnePaint` for why this keys on
   * `isPending` rather than `isFetching` (so a background poll never flashes grey over content) and
   * why an ERRORED section does not hold it shut.
   */
  const holdForOnePaint = shouldHoldForOnePaint({
    sections: [
      { hasData: data !== undefined, isPending, isError },
      { hasData: taxonomyQ.data !== undefined, isPending: taxonomyQ.isPending, isError: taxonomyQ.isError },
      { hasData: bannerQ.data !== undefined, isPending: bannerQ.isPending, isError: bannerQ.isError },
    ],
    waitedPastBudget,
  });

  /*
   * Whether the skeleton holds the banner's 150px. The same predicate `PromoBanner` uses, off the
   * same cache entry — otherwise the fix trades one shift for another: a skeleton with no banner
   * block, then a content pass that immediately reserves 150px.
   */
  const reserveBanner = shouldReserveBannerSlot({
    isPending: bannerQ.isPending,
    bannerCount: bannerQ.data?.length ?? 0,
  });

  /*
   * A pull refreshes BOTH server-driven sections, not just the cases.
   *
   * The taxonomy is cached for an hour, so a customer whose topic tiles failed to load had no way to
   * retry them at all — the gesture that looks like "reload this screen" only ever reloaded half of
   * it, and the half that was missing stayed missing until the cache expired.
   */
  const manual = useManualRefresh(refetch, taxonomyQ.refetch, bannerQ.refetch);

  /*
   * Refetch cases on focus. The poll only helps somebody already on the screen; arriving from
   * elsewhere would otherwise render the cached statuses first. expo-router keeps this screen
   * mounted across navigation, so on focus rather than on mount.
   */
  useFocusEffect(
    useCallback(() => {
      void refetch();
    }, [refetch]),
  );

  const tickets = useMemo(() => data?.tickets ?? [], [data]);
  const { open, past } = useMemo(() => partitionTickets(tickets), [tickets]);
  // Open cases first — those are the ones a customer came here to check on.
  const feedback = useMemo(() => [...open, ...past], [open, past]);

  const categories = useMemo(() => taxonomyQ.data?.categories ?? [], [taxonomyQ.data]);
  const topics = categories.slice(0, TOPIC_LIMIT);

  const helpItems = quickHelpFor(helpTab);

  const openReport = (categoryId?: string) =>
    router.push({
      pathname: '/support/create',
      params: categoryId ? { category: categoryId } : {},
    });


  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      {/*
        The avatar is back, at the customer's request, and it is a PERSON rather than initials.

        It was removed on the argument that a customer who has opened Support has a problem and
        should not be offered a way out into their profile. That argument was overruled by the
        person who owns the product, on the grounds that a support screen with an empty corner
        looks unfinished — and they are right that consistency with every other header matters more
        than the theoretical distraction.

        `Avatar` renders the customer's uploaded photo when they have one and a generated human
        illustration when they do not, which is the same treatment as the Home header. Initials in a
        circle were never wanted here.
      */}
      <ScreenHeader
        title="Support center"
        subtitle="Here for you, 24/7"
        right={
          <TouchableOpacity
            onPress={() => router.push('/account')}
            accessibilityRole="button"
            accessibilityLabel="My account"
            testID="support-avatar"
          >
            <Avatar url={user?.profileImageUrl} size={38} fallback={initials(user ?? {})} radius={19} />
          </TouchableOpacity>
        }
      />

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 100 }]}
        refreshControl={
          /*
            `manual.refreshing`, not `isRefetching` — see `lib/useManualRefresh.ts`. This screen
            polls its cases every 20 seconds and used to drive the pull-to-refresh spinner from the
            poll, so it announced itself three times a minute to somebody reading it.
          */
          <RefreshControl
            refreshing={manual.refreshing}
            onRefresh={manual.onRefresh}
            tintColor={colors.primary}
          />
        }
        showsVerticalScrollIndicator={false}
      >
        {/*
          ── THE THREE SERVER-DRIVEN SECTIONS ARRIVE TOGETHER ────────────────
          
          Reported: *"support screen doesn't load automatically, it loads one after the other"*.
          
          They were never sequential — all three requests start at once and none waits on another.
          What made it read as sequential is that each section had its own loading gate, and the
          three gates reserved three DIFFERENT heights, so the screen re-laid-out three times:
          150px of banner collapsing to nothing at the very top, a 24px spinner becoming ~300px of
          topic tiles, and a four-way feedback branch whose states are all different heights again.
          
          One gate now covers all three. Below it the sections render unconditionally, which is why
          the branches inside them are still there but now only reachable in the degraded case —
          past the reveal budget, when one request has stalled and the screen shows what it has
          rather than holding a grey box indefinitely.
          
          Everything AFTER this block — "Help you may need", the live-chat button — is local and
          renders immediately either way. That only works because the skeleton is the same height as
          what replaces it; otherwise the static half would still be shoved down.
        */}
        {holdForOnePaint ? (
          <SupportSkeleton reserveBanner={reserveBanner} />
        ) : (
          <>
            {/* ── Admin-posted notice ─────────────────────────────────────────
                Replaces what would have been a hardcoded "scheduled maintenance"
                card. An operator posts an incident or maintenance notice from the
                banners screen and it appears here, no release. Renders nothing when
                there is nothing active. */}
            <PromoBanner placement="support" />

            {/* ── Topics: a text grid, four across ────────────────────────────
            No big icons — short labels, as the reference has them. Each opens a
            case already classified into that category; "More" opens the report
            form on no preset so the customer can pick. */}
            {taxonomyQ.isLoading ? (
              <ActivityIndicator style={styles.gridLoader} color={colors.primary} />
            ) : (
              /*
                Icon above label, on a raised tile.

                The tiles were text-only: eight grey rectangles of wrapped words, which is
                slower to scan than eight distinct shapes and left "Verification (KYC)"
                breaking across three lines in a 23%-wide box. The glyph comes from
                lib/supportCategoryIcons.ts, which derives it from the server-supplied id or
                label and falls back to a neutral one — the taxonomy is server-driven, so a
                category added tomorrow must not arrive with an empty tile.
              */
              <View style={styles.grid}>
                {topics.map((c) => (
                  <TouchableOpacity
                    key={c.id}
                    style={[styles.topicTile, { backgroundColor: colors.card, borderColor: colors.border }]}
                    onPress={() => openReport(c.id)}
                    activeOpacity={0.75}
                    accessibilityRole="button"
                    accessibilityLabel={c.label}
                    testID={`support-topic-${c.id}`}
                  >
                    <View style={[styles.topicIcon, { backgroundColor: `${colors.primary}1F` }]}>
                      <Feather name={categoryIcon(c.id, c.label)} size={18} color={colors.primary} />
                    </View>
                    <Text
                      style={[styles.topicLabel, { color: colors.foreground }]}
                      numberOfLines={2}
                      /*
                        Capped scaling. At 1.3× a two-word label becomes three lines and the
                        tile grows past its neighbours, breaking the grid — the wrapping
                        complaint. The label still scales for accessibility, just not far
                        enough to reflow the row.
                      */
                      maxFontSizeMultiplier={1.2}
                    >
                      {c.label}
                    </Text>
                  </TouchableOpacity>
                ))}
                <TouchableOpacity
                  style={[styles.topicTile, { backgroundColor: colors.card, borderColor: colors.border }]}
                  onPress={() => openReport()}
                  activeOpacity={0.75}
                  accessibilityRole="button"
                  accessibilityLabel="More topics"
                  testID="support-topic-more"
                >
                  <View style={[styles.topicIcon, { backgroundColor: `${colors.primary}1F` }]}>
                    <Feather name="grid" size={18} color={colors.primary} />
                  </View>
                  <Text
                    style={[styles.topicLabel, { color: colors.primary }]}
                    maxFontSizeMultiplier={1.2}
                  >
                    More
                  </Text>
                </TouchableOpacity>
              </View>
            )}

            {/*
              ── My feedback: ONE row, opening the full list ────────────────────
              This was an inline list of three cases with a More/Less toggle that expanded in place. Two
              problems with that on a screen customers open in order to DO something:

                · it grew without bound, pushing "Help you may need" and the live-chat button off the
                  bottom for anyone who had raised a few things;
                · it put a list nobody came looking for in the middle of the screen.

              Now: a row with a count, and `support/tickets.tsx` holds the list, grouped open-then-closed.
              The same number of taps to read a case, and this screen is a fixed height again.

              The count comes from the same cache entry the list screen reads, so the two cannot disagree.
            */}
            <View style={styles.section}>
              <Text style={[styles.sectionTitle, { color: colors.foreground }]}>My feedback</Text>

              {isError && feedback.length === 0 ? (
                <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
                  <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
                    Couldn't load your cases.
                  </Text>
                  <TouchableOpacity onPress={() => refetch()} accessibilityRole="button">
                    <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
                  </TouchableOpacity>
                </View>
              ) : isLoading && feedback.length === 0 ? (
                <ActivityIndicator style={{ marginVertical: 16 }} color={colors.primary} />
              ) : feedback.length === 0 ? (
                <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
                  <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
                    You haven't raised anything yet. Pick a topic above or start a live chat.
                  </Text>
                </View>
              ) : (
                <TouchableOpacity
                  style={[styles.group, styles.summaryRow, { backgroundColor: colors.card, borderColor: colors.border }]}
                  onPress={() => router.push('/support/tickets')}
                  accessibilityRole="button"
                  accessibilityLabel={`My feedback, ${feedback.length} case${feedback.length === 1 ? '' : 's'}`}
                  testID="support-feedback-open-list"
                >
                  <View style={[styles.summaryIcon, { backgroundColor: `${colors.primary}18` }]}>
                    <Feather name="message-square" size={17} color={colors.primary} />
                  </View>
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={[styles.summaryTitle, { color: colors.foreground }]}>
                      {feedback.length} {feedback.length === 1 ? 'case' : 'cases'}
                    </Text>
                    {/*
                      The open count is the actionable half — a customer scanning this wants to know
                      whether anything is still with us, not the lifetime total.
                    */}
                    <Text style={[styles.summaryMeta, { color: colors.mutedForeground }]} numberOfLines={1}>
                      {open.length > 0
                        ? `${open.length} still open — tap to see all`
                        : 'All resolved — tap to see them'}
                    </Text>
                  </View>
                  <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
                </TouchableOpacity>
              )}
            </View>
          </>
        )}

        {/* ── Help you may need: tasks, on their own panel ────────────────── */}
        <View
          style={[
            styles.helpPanel,
            { backgroundColor: `${colors.success}12`, borderColor: `${colors.success}2E` },
          ]}
        >
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Help you may need</Text>

          {/*
            Segmented pills with a real selected state.

            The active tab was `backgroundColor: colors.background` — the same colour as
            the page behind the panel — so on a tinted panel the selection read as a hole
            rather than a raised segment, and the label only differed from its neighbours
            by going from grey to near-black. It is now a filled pill in the brand colour
            with its own foreground, which is unambiguous at a glance.
          */}
          <View style={[styles.helpTabs, { backgroundColor: `${colors.success}1A` }]}>
            {QUICK_HELP_TABS.map((t) => {
              const active = helpTab === t.id;
              return (
                <TouchableOpacity
                  key={t.id}
                  style={[
                    styles.helpTab,
                    active && { backgroundColor: colors.primaryFill, shadowColor: colors.foreground },
                  ]}
                  onPress={() => {
                    setHelpTab(t.id);
                    setExpandedHelp(null);
                  }}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  testID={`support-help-tab-${t.id}`}
                >
                  <Text
                    style={[
                      styles.helpTabText,
                      {
                        color: active ? colors.primaryForeground : colors.mutedForeground,
                        fontFamily: active ? 'Outfit_600SemiBold' : 'PlusJakartaSans_600SemiBold',
                      },
                    ]}
                    numberOfLines={1}
                    maxFontSizeMultiplier={1.15}
                  >
                    {t.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <View>
            {helpItems.map((item, i) => {
              const open = expandedHelp === item.id;
              return (
                /*
                  `layout` animates this row's own height change, so the rows below it
                  slide rather than jump when an answer opens.

                  Declarative Reanimated builders only — no `useAnimatedStyle`, no custom
                  worklet. That is deliberate: `lib/__tests__/workletSafety.test.ts` exists
                  because a hand-written worklet calling an imported function killed every
                  Android release build with no error screen. `LinearTransition` and
                  `FadeIn` are Reanimated's own pre-built animations and involve no code of
                  ours crossing into the UI runtime.
                */
                <Animated.View key={item.id} layout={LinearTransition.duration(200)}>
                  {i > 0 ? <View style={[styles.divider, { backgroundColor: `${colors.success}22` }]} /> : null}
                  {/* An FAQ: tapping a question reveals its answer in place, rather than
                      navigating away. The number is the scan anchor for a short ordered list. */}
                  <TouchableOpacity
                    style={styles.helpRow}
                    onPress={() => setExpandedHelp(open ? null : item.id)}
                    activeOpacity={0.7}
                    accessibilityRole="button"
                    accessibilityLabel={item.question}
                    accessibilityState={{ expanded: open }}
                    testID={`support-quick-${item.id}`}
                  >
                    <Text style={[styles.helpIndex, { color: colors.primary }]}>{i + 1}</Text>
                    <Text
                      style={[
                        styles.helpQuestion,
                        {
                          color: colors.foreground,
                          // The open question is the heading of what is below it.
                          fontFamily: open ? 'PlusJakartaSans_700Bold' : 'PlusJakartaSans_500Medium',
                        },
                      ]}
                      numberOfLines={2}
                    >
                      {item.question}
                    </Text>
                    <View
                      style={[
                        styles.helpChevron,
                        { backgroundColor: open ? `${colors.primary}1F` : 'transparent' },
                      ]}
                    >
                      <Feather
                        name={open ? 'chevron-up' : 'chevron-down'}
                        size={16}
                        color={open ? colors.primary : colors.mutedForeground}
                      />
                    </View>
                  </TouchableOpacity>
                  {open ? (
                    <Animated.Text
                      entering={FadeIn.duration(180)}
                      style={[styles.helpAnswer, { color: colors.mutedForeground }]}
                      testID={`support-answer-${item.id}`}
                    >
                      {item.answer}
                    </Animated.Text>
                  ) : null}
                </Animated.View>
              );
            })}
          </View>
        </View>

        {/*
          The engine is credited here and nowhere else a customer reads — the rule in
          pulsepay-web/src/__tests__/support-brand.test.ts. "PulsePay Support" is the product,
          "Powered by PulseAssist" is the one place the engine is named.
        */}
        <Text style={[styles.credit, { color: colors.mutedForeground }]}>
          PulsePay Support · Powered by PulseAssist
        </Text>
      </ScrollView>

      {/* ── Live chat: pinned, so the way to a person never moves ─────────── */}
      <View
        style={[
          styles.footer,
          { paddingBottom: (bottomPad || 16) + 4, backgroundColor: colors.background, borderTopColor: colors.border },
        ]}
      >
        {/*
          The icon, the label and the wait time on one baseline.

          It was an icon and the words "Live chat" centred together with nothing said about
          what happens next. The availability is the reason somebody presses it — "is
          anyone actually there?" — so it is stated on the button rather than discovered
          after tapping. A live dot beside it because the answer is yes, always.

          ## Why "24/7" is a claim this product can keep

          Worth writing down, because nothing in this codebase defines support hours, an
          on-call rota or a response SLA, and a reader checking the claim against the code
          will not find one. Confirmed by the owner on 2026-09-22: the cover is deliberately
          the ASSISTANT, not a night shift. `/support/chat` opens on the assistant, which
          answers immediately whatever the hour; `wantsHuman` hands over to a person IN
          PLACE, in the same thread, when one is available. So the escalation order is
          "a person resolves it, and outside those hours the assistant does" — which means
          nobody who opens this screen at 3am is left with nothing.

          The consequence to protect: this claim depends on the assistant actually being
          reachable. `/api/ai/status` is already consulted on the chat screen, so if the
          assistant is ever disabled or down, THIS is the copy that becomes untrue and the
          button should say something narrower. Do not let the two drift apart.
        */}
        <TouchableOpacity
          style={[styles.liveChat, { backgroundColor: colors.primaryFill }]}
          onPress={() => router.push('/support/chat')}
          activeOpacity={0.9}
          accessibilityRole="button"
          accessibilityLabel="Live chat — instant, 24 hours a day"
          testID="support-live-chat"
        >
          <Feather name="message-circle" size={20} color="#FFFFFF" />
          <View style={styles.liveChatCopy}>
            <Text style={styles.liveChatText} numberOfLines={1}>Live chat</Text>
            <View style={styles.liveChatMetaRow}>
              <View style={styles.liveDot} />
              <Text style={styles.liveChatMeta} numberOfLines={1}>Instant 24/7 support</Text>
            </View>
          </View>
          <Feather name="arrow-right" size={19} color="rgba(255,255,255,0.85)" />
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 6, gap: 24 },

  gridLoader: { marginVertical: 24 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 10 },
  /*
   * THREE across, not four.
   *
   * Four-across is what produced the wrapping complaint: `width: '23%'` is about 65px of
   * usable width after padding, and "Verification (KYC)" cannot fit a twelve-character
   * word into that at a legible size — it broke across three lines and made the tile
   * taller than its neighbours. At 31.5% the same label has ~93px and sits on one or two
   * comfortable lines. Eight categories plus "More" fills three rows exactly.
   *
   * `rowGap` only: `justifyContent: space-between` supplies the horizontal gaps, and a
   * `columnGap` on top of it would double-count and push the third tile off the row.
   */
  topicTile: {
    width: '31.5%',
    minHeight: 92,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 14,
    paddingHorizontal: 8,
  },
  topicIcon: { width: 38, height: 38, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  topicLabel: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11.5,
    lineHeight: 15,
    textAlign: 'center',
  },

  section: { gap: 12 },
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  moreLink: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },

  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16, gap: 6 },
  group: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, overflow: 'hidden' },
  summaryRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 15 },
  summaryIcon: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  summaryTitle: { fontSize: 15, fontWeight: '700' },
  summaryMeta: { fontSize: 12 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, marginTop: 2 },

  divider: { height: StyleSheet.hairlineWidth, marginLeft: 14 },
  feedbackRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 14 },
  feedbackTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  /* The reference is a code, so it gets tabular figures and a monospace-ish tracking. */
  feedbackRef: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11,
    letterSpacing: 0.5,
    flexShrink: 1,
    fontVariant: ['tabular-nums'],
  },
  feedbackSubject: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14.5, lineHeight: 19 },
  feedbackMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  /* Soft tinted ground + full-strength text: legible on both themes, unlike a fixed hex. */
  badge: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  badgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10, letterSpacing: 0.2 },

  helpPanel: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 18, padding: 16, gap: 14 },
  helpTabs: { flexDirection: 'row', borderRadius: 999, padding: 4, gap: 4 },
  helpTab: {
    flex: 1,
    paddingVertical: 9,
    paddingHorizontal: 6,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    /* Only takes effect on the active pill, which sets a shadowColor. */
    shadowOpacity: 0.18,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  helpTabText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  helpRow: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14 },
  helpChevron: { width: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  helpIndex: { fontFamily: 'Outfit_700Bold', fontSize: 14, width: 14, textAlign: 'center' },
  helpQuestion: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14, flex: 1 },
  helpAnswer: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    lineHeight: 19,
    paddingLeft: 28,
    paddingRight: 4,
    paddingBottom: 14,
  },

  credit: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, textAlign: 'center', marginTop: 2 },

  footer: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 20,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  /*
   * Standard padding and a fixed height, with the content laid out left-to-right rather
   * than clustered in the centre: icon, then a two-line copy block, then the affordance
   * arrow. Centring worked when the label was two words and stopped working the moment
   * the wait time joined it.
   */
  liveChat: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    borderRadius: 30,
    height: 62,
    paddingHorizontal: 20,
  },
  liveChatCopy: { flex: 1, minWidth: 0, gap: 2 },
  liveChatText: { fontFamily: 'Outfit_700Bold', fontSize: 16, color: '#FFFFFF' },
  liveChatMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  /* A solid light dot on the coral fill — "someone is there" in one glyph. */
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#8FE3B0' },
  liveChatMeta: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11.5,
    color: 'rgba(255,255,255,0.88)',
    flexShrink: 1,
  },
});
