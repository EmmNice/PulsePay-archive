/**
 * Support centre.
 *
 * ## The shape this screen has, and why
 *
 * Modelled on the reference the customer asked for — a support *centre*, not a
 * ticket inbox. Top to bottom:
 *
 *   1. a title header ("Support center" / "Here for you, 24/7") with the account
 *      avatar top-right, so the customer can jump to their profile from here;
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

import React, { useCallback, useMemo, useState } from 'react';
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
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { PromoBanner } from '@/components/PromoBanner';
import { Avatar } from '@/components/Avatar';
import { useAuth } from '@/context/AuthContext';
import { initials } from '@/lib/profileLogic';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api, formatDate } from '@/lib/api';
import {
  isOpenTicket,
  partitionTickets,
  type SupportCategory,
  type SupportTicket,
} from '@/lib/supportLogic';
import {
  QUICK_HELP_TABS,
  quickHelpFor,
  type QuickHelpGroup,
} from '@/lib/supportQuickHelp';

/** How many topic tiles precede the "More" tile — a 4-across grid, two rows. */
const TOPIC_LIMIT = 7;
/** How many cases show before the "More" toggle reveals the rest. */
const FEEDBACK_PREVIEW = 3;

export default function SupportHomeScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user } = useAuth();
  const [helpTab, setHelpTab] = useState<QuickHelpGroup>('hot');
  const [expandedHelp, setExpandedHelp] = useState<string | null>(null);
  const [showAllFeedback, setShowAllFeedback] = useState(false);

  const { data, isLoading, isError, refetch, isRefetching } = useQuery({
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
    queryKey: ['support', 'categories'],
    queryFn: () => api.get<{ categories: SupportCategory[] }>('/api/support/categories'),
    staleTime: 60 * 60 * 1000,
    retry: 1,
  });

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
  const shownFeedback = showAllFeedback ? feedback : feedback.slice(0, FEEDBACK_PREVIEW);

  const categories = useMemo(() => taxonomyQ.data?.categories ?? [], [taxonomyQ.data]);
  const topics = categories.slice(0, TOPIC_LIMIT);

  const helpItems = quickHelpFor(helpTab);

  const openReport = (categoryId?: string) =>
    router.push({
      pathname: '/support/create',
      params: categoryId ? { category: categoryId } : {},
    });

  const openCase = (reference: string) =>
    router.push({ pathname: '/support/[reference]', params: { reference } });

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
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
          <RefreshControl refreshing={isRefetching} onRefresh={refetch} tintColor={colors.primary} />
        }
        showsVerticalScrollIndicator={false}
      >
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
          <View style={styles.grid}>
            {topics.map((c) => (
              <TouchableOpacity
                key={c.id}
                style={[styles.topicTile, { backgroundColor: colors.card }]}
                onPress={() => openReport(c.id)}
                accessibilityRole="button"
                accessibilityLabel={c.label}
                testID={`support-topic-${c.id}`}
              >
                <Text style={[styles.topicLabel, { color: colors.foreground }]} numberOfLines={2}>
                  {c.label}
                </Text>
              </TouchableOpacity>
            ))}
            <TouchableOpacity
              style={[styles.topicTile, { backgroundColor: colors.card }]}
              onPress={() => openReport()}
              accessibilityRole="button"
              accessibilityLabel="More topics"
              testID="support-topic-more"
            >
              <Feather name="grid" size={16} color={colors.primary} />
              <Text style={[styles.topicLabel, { color: colors.primary, marginTop: 4 }]}>More</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* ── My feedback: the customer's own cases ───────────────────────── */}
        <View style={styles.section}>
          <View style={styles.sectionHead}>
            <Text style={[styles.sectionTitle, { color: colors.foreground }]}>My feedback</Text>
            {feedback.length > FEEDBACK_PREVIEW && (
              <TouchableOpacity
                onPress={() => setShowAllFeedback((v) => !v)}
                accessibilityRole="button"
                testID="support-feedback-more"
              >
                <Text style={[styles.moreLink, { color: colors.primary }]}>
                  {showAllFeedback ? 'Less' : 'More'}
                </Text>
              </TouchableOpacity>
            )}
          </View>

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
            <View style={[styles.group, { backgroundColor: colors.card, borderColor: colors.border }]}>
              {shownFeedback.map((t, i) => (
                <View key={t.reference}>
                  {i > 0 ? <View style={[styles.divider, { backgroundColor: colors.border }]} /> : null}
                  <TouchableOpacity
                    style={styles.feedbackRow}
                    onPress={() => openCase(t.reference)}
                    accessibilityRole="button"
                    testID={`support-feedback-${t.reference}`}
                  >
                    <View
                      style={[
                        styles.dot,
                        { backgroundColor: isOpenTicket(t.status) ? colors.primary : colors.border },
                      ]}
                    />
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.feedbackSubject, { color: colors.foreground }]} numberOfLines={1}>
                        {t.subject}
                      </Text>
                      <Text style={[styles.feedbackMeta, { color: colors.mutedForeground }]} numberOfLines={1}>
                        {t.statusLabel} · updated {formatDate(t.updatedAt)}
                      </Text>
                    </View>
                    <Feather name="chevron-right" size={17} color={colors.mutedForeground} />
                  </TouchableOpacity>
                </View>
              ))}
            </View>
          )}
        </View>

        {/* ── Help you may need: tasks, on their own panel ────────────────── */}
        <View
          style={[
            styles.helpPanel,
            { backgroundColor: `${colors.success}12`, borderColor: `${colors.success}2E` },
          ]}
        >
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Help you may need</Text>

          <View style={[styles.helpTabs, { backgroundColor: `${colors.success}1A` }]}>
            {QUICK_HELP_TABS.map((t) => {
              const active = helpTab === t.id;
              return (
                <TouchableOpacity
                  key={t.id}
                  style={[styles.helpTab, active && { backgroundColor: colors.background }]}
                  onPress={() => {
                    setHelpTab(t.id);
                    setExpandedHelp(null);
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  testID={`support-help-tab-${t.id}`}
                >
                  <Text
                    style={[
                      styles.helpTabText,
                      { color: active ? colors.foreground : colors.mutedForeground },
                    ]}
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
                <View key={item.id}>
                  {i > 0 ? <View style={[styles.divider, { backgroundColor: `${colors.success}22` }]} /> : null}
                  {/* An FAQ: tapping a question reveals its answer in place, rather than
                      navigating away. The number is the scan anchor for a short ordered list. */}
                  <TouchableOpacity
                    style={styles.helpRow}
                    onPress={() => setExpandedHelp(open ? null : item.id)}
                    accessibilityRole="button"
                    accessibilityLabel={item.question}
                    accessibilityState={{ expanded: open }}
                    testID={`support-quick-${item.id}`}
                  >
                    <Text style={[styles.helpIndex, { color: colors.primary }]}>{i + 1}</Text>
                    <Text style={[styles.helpQuestion, { color: colors.foreground }]} numberOfLines={2}>
                      {item.question}
                    </Text>
                    <Feather name={open ? 'chevron-up' : 'chevron-down'} size={17} color={colors.mutedForeground} />
                  </TouchableOpacity>
                  {open ? (
                    <Text
                      style={[styles.helpAnswer, { color: colors.mutedForeground }]}
                      testID={`support-answer-${item.id}`}
                    >
                      {item.answer}
                    </Text>
                  ) : null}
                </View>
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
        <TouchableOpacity
          style={[styles.liveChat, { backgroundColor: colors.primaryFill }]}
          onPress={() => router.push('/support/chat')}
          accessibilityRole="button"
          accessibilityLabel="Live chat"
          testID="support-live-chat"
        >
          <Feather name="message-circle" size={19} color="#FFFFFF" />
          <Text style={styles.liveChatText}>Live chat</Text>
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
   * FOUR across, as the reference lays it out, so every category label is a short
   * scannable chip rather than a full-width row. `width: '23%'` with
   * space-between leaves the inter-tile gaps without a fifth tile creeping onto a
   * row. Two rows of four cover seven categories plus "More".
   */
  topicTile: {
    width: '23%',
    minHeight: 62,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    paddingHorizontal: 6,
  },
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
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, marginTop: 2 },

  divider: { height: StyleSheet.hairlineWidth, marginLeft: 14 },
  feedbackRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 14 },
  dot: { width: 9, height: 9, borderRadius: 5 },
  feedbackSubject: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  feedbackMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 2 },

  helpPanel: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 18, padding: 16, gap: 14 },
  helpTabs: { flexDirection: 'row', borderRadius: 12, padding: 3, gap: 4 },
  helpTab: { flex: 1, paddingVertical: 7, borderRadius: 9, alignItems: 'center' },
  helpTabText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  helpRow: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 13 },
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
  liveChat: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    borderRadius: 30,
    paddingVertical: 16,
  },
  liveChatText: { fontFamily: 'Outfit_700Bold', fontSize: 16, color: '#FFFFFF' },
});
