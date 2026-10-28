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
    refetchInterval: 20_000,
  });

  const taxonomyQ = useQuery({
    queryKey: [...SUPPORT_CATEGORIES.key],
    queryFn: () => api.get<{ categories: SupportCategory[] }>(SUPPORT_CATEGORIES.path),
    staleTime: SUPPORT_CATEGORIES.staleTime,
    retry: 1,
  });

  const bannerSpec = bannerQuerySpec('support');
  const bannerQ = useQuery({
    queryKey: [...bannerSpec.key],
    queryFn: () => api.get<unknown[]>(bannerSpec.path),
    staleTime: bannerSpec.staleTime,
    retry: bannerSpec.retry,
    refetchInterval: false,
  });

  const [waitedPastBudget, setWaitedPastBudget] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaitedPastBudget(true), REVEAL_BUDGET_MS);
    return () => clearTimeout(timer);
  }, []);

  const holdForOnePaint = shouldHoldForOnePaint({
    sections: [
      { hasData: data !== undefined, isPending, isError },
      { hasData: taxonomyQ.data !== undefined, isPending: taxonomyQ.isPending, isError: taxonomyQ.isError },
      { hasData: bannerQ.data !== undefined, isPending: bannerQ.isPending, isError: bannerQ.isError },
    ],
    waitedPastBudget,
  });

  const reserveBanner = shouldReserveBannerSlot({
    isPending: bannerQ.isPending,
    bannerCount: bannerQ.data?.length ?? 0,
  });

  const manual = useManualRefresh(refetch, taxonomyQ.refetch, bannerQ.refetch);

  useFocusEffect(
    useCallback(() => {
      void refetch();
    }, [refetch]),
  );

  const tickets = useMemo(() => data?.tickets ?? [], [data]);
  const { open, past } = useMemo(() => partitionTickets(tickets), [tickets]);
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
      {}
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
          <RefreshControl
            refreshing={manual.refreshing}
            onRefresh={manual.onRefresh}
            tintColor={colors.primary}
          />
        }
        showsVerticalScrollIndicator={false}
      >
        {}
        {holdForOnePaint ? (
          <SupportSkeleton reserveBanner={reserveBanner} />
        ) : (
          <>
            {}
            <PromoBanner placement="support" />

            {}
            {taxonomyQ.isLoading ? (
              <ActivityIndicator style={styles.gridLoader} color={colors.primary} />
            ) : (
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

            {}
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
                    {}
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

        {}
        <View
          style={[
            styles.helpPanel,
            { backgroundColor: `${colors.success}12`, borderColor: `${colors.success}2E` },
          ]}
        >
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Help you may need</Text>

          {}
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
                        fontFamily: active ? 'PlusJakartaSans_600SemiBold' : 'PlusJakartaSans_600SemiBold',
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
                <Animated.View key={item.id} layout={LinearTransition.duration(200)}>
                  {i > 0 ? <View style={[styles.divider, { backgroundColor: `${colors.success}22` }]} /> : null}
                  {}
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

        {}
        <Text style={[styles.credit, { color: colors.mutedForeground }]}>
          PulsePay Support · Powered by PulseAssist
        </Text>
      </ScrollView>

      {}
      <View
        style={[
          styles.footer,
          { paddingBottom: (bottomPad || 16) + 4, backgroundColor: colors.background, borderTopColor: colors.border },
        ]}
      >
        {}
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
  sectionTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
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
  feedbackRef: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11,
    letterSpacing: 0.5,
    flexShrink: 1,
    fontVariant: ['tabular-nums'],
  },
  feedbackSubject: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14.5, lineHeight: 19 },
  feedbackMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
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
    shadowOpacity: 0.18,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  helpTabText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  helpRow: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14 },
  helpChevron: { width: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  helpIndex: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14, width: 14, textAlign: 'center' },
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
    gap: 14,
    borderRadius: 30,
    height: 62,
    paddingHorizontal: 20,
  },
  liveChatCopy: { flex: 1, minWidth: 0, gap: 2 },
  liveChatText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 16, color: '#FFFFFF' },
  liveChatMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#8FE3B0' },
  liveChatMeta: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11.5,
    color: 'rgba(255,255,255,0.88)',
    flexShrink: 1,
  },
});
