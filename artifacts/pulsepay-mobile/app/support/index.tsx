/**
 * Help & Support.
 *
 * ## What was wrong with this screen
 *
 * It opened with "Chat with support" and "Report an issue", so every question became a case. A
 * customer wondering why a transfer was slow had the same two options as one reporting fraud,
 * and the third card was a paragraph explaining how to report a transaction. Below that sat the
 * case list, which was the real subject of the screen — a ticket inbox with a compose button on
 * top, not a help centre.
 *
 * Meanwhile the server already publishes a real taxonomy: nine categories, around forty-five
 * specific issues, each flagged for whether it needs a person (`support/taxonomy.ts`). All of
 * that content existed and was only used to fill two dropdowns *after* the customer had already
 * committed to opening a case.
 *
 * ## What it is now
 *
 * Search first. A customer types "debited" and taps the exact issue — two taps from problem to a
 * correctly-classified case, instead of choosing a category from a dropdown and describing it
 * from scratch. Then the topics as a grid, then the ways to reach a person, then their cases.
 *
 * Deliberately NOT an FAQ with answers: there is no knowledge base behind this screen, and
 * writing one into the app would be inventing answers that nothing keeps true. Searching real
 * topics is honest and is the part that actually saves the customer time.
 *
 * Cases moved below the help content and the contact rows moved out of the list footer. As a
 * footer they sat after the cases, so "Email us" was in a different place depending on how many
 * open cases you had — the one thing on a support screen that should never move.
 */

import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Linking,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { PromoBanner } from '@/components/PromoBanner';
import { QUICK_HELP, quickHelpDestination } from '@/lib/supportQuickHelp';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api, formatDate } from '@/lib/api';
import {
  partitionTickets,
  ticketStatusTone,
  type SupportCategory,
  type SupportTicket,
  type TicketTone,
} from '@/lib/supportLogic';
import { searchTopics, topicIcon, type SupportTopic } from '@/lib/supportTopics';

const SUPPORT_EMAIL = 'support@pulsepay.com.ng';

function toneColor(tone: TicketTone, colors: ReturnType<typeof useColors>): string {
  if (tone === 'success') return colors.success;
  if (tone === 'warning') return colors.warning;
  return colors.primary;
}

export default function SupportHomeScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const [tab, setTab] = useState<'open' | 'past'>('open');
  const [query, setQuery] = useState('');

  const { data, isLoading, isError, refetch, isRefetching } = useQuery({
    queryKey: ['support', 'tickets'],
    queryFn: () => api.get<{ tickets: SupportTicket[] }>('/api/support/tickets'),
    retry: 1,
    /*
     * An agent can change a case's status at any moment, and this list is where the customer
     * looks to see it. Without a poll it showed whatever the 30-second global staleTime had
     * cached and then never moved while somebody sat here waiting — which is most of the
     * reported "Under review doesn't show on the app".
     *
     * 20 seconds, matching the detail screen, so the two cannot disagree about the same case.
     */
    refetchInterval: 20_000,
  });

  /*
   * The same taxonomy the report form uses, cached for an hour. Served from the server so a new
   * category does not need an app release — which is why `topicIcon` has a fallback.
   */
  const taxonomyQ = useQuery({
    queryKey: ['support', 'categories'],
    queryFn: () => api.get<{ categories: SupportCategory[] }>('/api/support/categories'),
    staleTime: 60 * 60 * 1000,
    retry: 1,
  });
  const categories = useMemo(() => taxonomyQ.data?.categories ?? [], [taxonomyQ.data]);

  /*
   * And immediately on focus. The poll only helps somebody already on the screen; arriving
   * from elsewhere would otherwise render the cached statuses first. expo-router keeps this
   * screen mounted across navigation, so on focus rather than on mount.
   */
  useFocusEffect(
    useCallback(() => {
      void refetch();
    }, [refetch]),
  );

  const tickets = useMemo(() => data?.tickets ?? [], [data]);
  const { open, past } = useMemo(() => partitionTickets(tickets), [tickets]);

  const results = useMemo(() => searchTopics(categories, query), [categories, query]);
  const searching = query.trim().length > 0;

  const openReport = (categoryId?: string, issueId?: string) =>
    router.push({
      pathname: '/support/create',
      params: {
        ...(categoryId ? { category: categoryId } : {}),
        ...(issueId ? { issue: issueId } : {}),
      },
    });

  /*
   * While searching, the case list is suppressed. Results and cases in one scroll would put two
   * unrelated lists under one search box, and it would be unclear which the search applied to.
   */
  const shown = searching ? [] : tab === 'open' ? open : past;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      {/*
        The engine is credited here and nowhere else a customer reads — the rule set out in
        pulsepay-web/src/__tests__/support-brand.test.ts. An earlier pass at this redesign
        removed the subtitle as vendor noise; that test caught it, correctly. "PulsePay Support"
        is the product, "Powered by PulseAssist" is the one place the engine is named, and
        deleting the credit is as much a violation as over-using it.
      */}
      <ScreenHeader title="PulsePay Support" subtitle="Powered by PulseAssist" />

      <FlatList
        data={shown}
        keyExtractor={(t) => t.reference}
        contentContainerStyle={[styles.list, { paddingBottom: bottomPad + 24 }]}
        onRefresh={refetch}
        refreshing={isRefetching}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            {/*
              ── Ask ──────────────────────────────────────────────────────
              The search leads the body. No second heading above it: the screen is already
              titled "PulsePay Support", and "How can we help?" underneath that was the same
              sentence twice.
            */}
            <View>
              <View
                style={[styles.searchBox, { backgroundColor: colors.card, borderColor: colors.border }]}
              >
                <Feather name="search" size={17} color={colors.mutedForeground} />
                <TextInput
                  value={query}
                  onChangeText={setQuery}
                  placeholder="Tell us what happened"
                  placeholderTextColor={colors.mutedForeground}
                  style={[styles.searchInput, { color: colors.foreground }]}
                  autoCorrect={false}
                  returnKeyType="search"
                  accessibilityLabel="Search help topics"
                  testID="support-search"
                />
                {searching && (
                  <TouchableOpacity onPress={() => setQuery('')} accessibilityLabel="Clear search">
                    <Feather name="x" size={17} color={colors.mutedForeground} />
                  </TouchableOpacity>
                )}
              </View>
            </View>

            {/* ── Search results ─────────────────────────────────────────── */}
            {searching && (
              <View style={{ gap: 8 }} testID="support-search-results">
                {results.length === 0 ? (
                  <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
                    <Text style={[styles.noMatchTitle, { color: colors.foreground }]}>
                      No topic matches that
                    </Text>
                    <Text style={[styles.noMatchBody, { color: colors.mutedForeground }]}>
                      Report it anyway and we'll open a case you can track.
                    </Text>
                    <TouchableOpacity
                      style={[styles.noMatchAction, { borderColor: colors.border }]}
                      onPress={() => openReport()}
                      accessibilityRole="button"
                      testID="support-report-anyway"
                    >
                      <Feather name="plus" size={15} color={colors.primary} />
                      <Text style={[styles.noMatchActionText, { color: colors.primary }]}>
                        Report an issue
                      </Text>
                    </TouchableOpacity>
                  </View>
                ) : (
                  results.map((topic) => (
                    <TopicResultRow
                      key={`${topic.categoryId}:${topic.issueId}`}
                      topic={topic}
                      colors={colors}
                      onPress={() => openReport(topic.categoryId, topic.issueId)}
                    />
                  ))
                )}
              </View>
            )}

            {!searching && (
              <>
                {/* ── A case already under way ──────────────────────────── */}
                {open.length > 0 && (
                  <TouchableOpacity
                    style={[
                      styles.openBanner,
                      { backgroundColor: `${colors.warning}12`, borderColor: `${colors.warning}40` },
                    ]}
                    onPress={() =>
                      router.push({
                        pathname: '/support/[reference]',
                        params: { reference: open[0]!.reference },
                      })
                    }
                    accessibilityRole="button"
                    testID="support-open-banner"
                  >
                    <Feather name="clock" size={16} color={colors.warning} />
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.openBannerTitle, { color: colors.foreground }]}>
                        {open.length === 1
                          ? '1 case in progress'
                          : `${open.length} cases in progress`}
                      </Text>
                      <Text
                        style={[styles.openBannerSub, { color: colors.mutedForeground }]}
                        numberOfLines={1}
                      >
                        {open[0]!.statusLabel} · {open[0]!.subject}
                      </Text>
                    </View>
                    <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
                  </TouchableOpacity>
                )}

                {/* ── Notice, posted from the admin panel ──────────────── */}
                {/*
                  Replaces what would have been a hardcoded "scheduled maintenance"
                  card. An operator posts a security tip, an incident notice or a
                  maintenance warning from the banners screen and it appears here —
                  no app release. Renders NOTHING when there is nothing active, so
                  the screen does not carry an empty slot for most of its life.
                */}
                <PromoBanner placement="support" />

                {/* ── Topics: two across ───────────────────────────────── */}
                <View>
                  <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
                    What do you need help with?
                  </Text>
                  {taxonomyQ.isLoading ? (
                    <ActivityIndicator style={{ marginTop: 20 }} color={colors.primary} />
                  ) : (
                    <View style={styles.topicGrid}>
                      {categories.map((c) => (
                        <TouchableOpacity
                          key={c.id}
                          style={[styles.topicTile, { backgroundColor: colors.card, borderColor: colors.border }]}
                          onPress={() => openReport(c.id)}
                          accessibilityRole="button"
                          testID={`support-topic-${c.id}`}
                        >
                          <View style={[styles.topicIcon, { backgroundColor: `${colors.primary}14` }]}>
                            <Feather name={topicIcon(c.id) as any} size={18} color={colors.primary} />
                          </View>
                          {/*
                            One line, beside the icon rather than under it. At three
                            across every label wrapped to two truncated lines
                            ("Transaction" / "dispute"), which is what made the grid
                            look cramped rather than designed.
                          */}
                          <Text style={[styles.topicLabel, { color: colors.foreground }]} numberOfLines={2}>
                            {c.label}
                          </Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  )}
                </View>

                {/* ── Help you may need ────────────────────────────────── */}
                {/*
                  Distinct from the topic grid above, and the distinction is the
                  point: those are problems and route into a report form, these are
                  TASKS and route to the screen that completes them. Sending "how do
                  I increase my limit" into report-an-issue would be absurd.
                  
                  No "Office address" row — PulsePay has no branch to visit, so
                  publishing one invites a wasted journey.
                */}
                <View>
                  <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
                    Help you may need
                  </Text>
                  <View style={[styles.contactGroup, { backgroundColor: colors.card, borderColor: colors.border }]}>
                    {QUICK_HELP.map((item, i) => (
                      <View key={item.id}>
                        {i > 0 ? <View style={[styles.divider, { backgroundColor: colors.border }]} /> : null}
                        <TouchableOpacity
                          style={styles.quickRow}
                          onPress={() => {
                            const dest = quickHelpDestination(item);
                            router.push(
                              dest.params
                                ? ({ pathname: dest.pathname, params: dest.params } as any)
                                : (dest.pathname as any),
                            );
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={item.question}
                          testID={`support-quick-${item.id}`}
                        >
                          {/*
                            Numbered, as the reference does. The number is the scan
                            anchor — it tells the customer this is a short ordered
                            list of common questions rather than an open-ended menu.
                          */}
                          <Text style={[styles.quickIndex, { color: colors.primary }]}>{i + 1}</Text>
                          <Text
                            style={[styles.quickQuestion, { color: colors.foreground }]}
                            numberOfLines={2}
                          >
                            {item.question}
                          </Text>
                          <Feather name="chevron-right" size={17} color={colors.mutedForeground} />
                        </TouchableOpacity>
                      </View>
                    ))}
                  </View>
                </View>

                {/* ── Reach a person ───────────────────────────────────── */}
                <View>
                  <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Talk to us</Text>
                  <View style={[styles.contactGroup, { backgroundColor: colors.card, borderColor: colors.border }]}>
                    <ContactRow
                      icon="message-circle"
                      title="Chat with support"
                      subtitle="Instant answers, or we'll bring in the team"
                      onPress={() => router.push('/support/chat')}
                      colors={colors}
                      testID="support-chat-row"
                    />
                    <View style={[styles.divider, { backgroundColor: colors.border }]} />
                    <ContactRow
                      icon="mail"
                      title="Email us"
                      subtitle={SUPPORT_EMAIL}
                      onPress={() => Linking.openURL(`mailto:${SUPPORT_EMAIL}`)}
                      colors={colors}
                      testID="support-email-row"
                    />
                  </View>
                </View>

                {/* ── Cases ────────────────────────────────────────────── */}
                {tickets.length > 0 && (
                  <View style={styles.casesHeader}>
                    <Text style={[styles.sectionTitle, { color: colors.foreground }]}>My cases</Text>
                    <View style={[styles.tabs, { backgroundColor: colors.muted }]}>
                      <TabButton
                        label={`Open (${open.length})`}
                        active={tab === 'open'}
                        onPress={() => setTab('open')}
                        colors={colors}
                      />
                      <TabButton
                        label={`Past (${past.length})`}
                        active={tab === 'past'}
                        onPress={() => setTab('past')}
                        colors={colors}
                      />
                    </View>
                  </View>
                )}
              </>
            )}
          </View>
        }
        renderItem={({ item }) => {
          const tone = toneColor(ticketStatusTone(item.status), colors);
          return (
            <TouchableOpacity
              style={[styles.ticketRow, { borderColor: colors.border, backgroundColor: colors.card }]}
              onPress={() =>
                router.push({ pathname: '/support/[reference]', params: { reference: item.reference } })
              }
              accessibilityRole="button"
            >
              <View style={styles.ticketBody}>
                <View style={styles.ticketTop}>
                  <Text style={[styles.ticketRef, { color: colors.mutedForeground }]}>{item.reference}</Text>
                  <View style={[styles.badge, { backgroundColor: `${tone}18` }]}>
                    <Text style={[styles.badgeText, { color: tone }]}>{item.statusLabel}</Text>
                  </View>
                </View>
                <Text style={[styles.ticketSubject, { color: colors.foreground }]} numberOfLines={1}>
                  {item.subject}
                </Text>
                <Text style={[styles.ticketMeta, { color: colors.mutedForeground }]}>
                  {item.categoryLabel} · updated {formatDate(item.updatedAt)}
                </Text>
              </View>
              <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
            </TouchableOpacity>
          );
        }}
        ItemSeparatorComponent={() => <View style={{ height: 10 }} />}
        ListEmptyComponent={
          /*
           * Only about the cases, and only once there are some. An empty-case message under a
           * help centre reads as though the screen itself is empty — and while searching, the
           * results block is already saying whatever needs saying.
           */
          searching || tickets.length === 0 ? null : isLoading ? (
            <ActivityIndicator style={styles.loader} color={colors.primary} />
          ) : isError ? (
            <View style={styles.empty}>
              <Feather name="wifi-off" size={34} color={colors.mutedForeground} />
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>
                Couldn't load your cases
              </Text>
              <TouchableOpacity onPress={() => refetch()}>
                <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={styles.empty}>
              <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
                {tab === 'open'
                  ? 'No open cases.'
                  : 'Resolved cases will appear here.'}
              </Text>
            </View>
          )
        }
      />
    </View>
  );
}

/** One search hit: the issue, its category, and whether it goes straight to a person. */
function TopicResultRow({
  topic,
  colors,
  onPress,
}: {
  topic: SupportTopic;
  colors: ReturnType<typeof useColors>;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      style={[styles.resultRow, { backgroundColor: colors.card, borderColor: colors.border }]}
      onPress={onPress}
      accessibilityRole="button"
      testID={`support-result-${topic.categoryId}-${topic.issueId}`}
    >
      <View style={[styles.resultIcon, { backgroundColor: `${colors.primary}14` }]}>
        <Feather name={topicIcon(topic.categoryId) as any} size={16} color={colors.primary} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={[styles.resultLabel, { color: colors.foreground }]}>{topic.issueLabel}</Text>
        <Text style={[styles.resultMeta, { color: colors.mutedForeground }]}>
          {topic.categoryLabel}
          {/*
            Said here rather than discovered after submitting. `sensitive` means the case is
            routed to a person instead of the assistant, and a customer reporting fraud should
            know a human is coming before they type it out.
          */}
          {topic.sensitive ? ' · a person will handle this' : ''}
        </Text>
      </View>
      <Feather name="chevron-right" size={17} color={colors.mutedForeground} />
    </TouchableOpacity>
  );
}

function ContactRow({
  icon,
  title,
  subtitle,
  onPress,
  colors,
  testID,
}: {
  icon: string;
  title: string;
  subtitle: string;
  onPress: () => void;
  colors: ReturnType<typeof useColors>;
  testID: string;
}) {
  return (
    <TouchableOpacity
      style={styles.contactRow}
      onPress={onPress}
      accessibilityRole="button"
      testID={testID}
    >
      <View style={[styles.contactIcon, { backgroundColor: `${colors.primary}14` }]}>
        <Feather name={icon as any} size={16} color={colors.primary} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={[styles.contactTitle, { color: colors.foreground }]}>{title}</Text>
        <Text style={[styles.contactSub, { color: colors.mutedForeground }]}>{subtitle}</Text>
      </View>
      <Feather name="chevron-right" size={17} color={colors.mutedForeground} />
    </TouchableOpacity>
  );
}

function TabButton({
  label,
  active,
  onPress,
  colors,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
  colors: ReturnType<typeof useColors>;
}) {
  return (
    <TouchableOpacity
      onPress={onPress}
      style={[styles.tab, active && { backgroundColor: colors.card }]}
      accessibilityRole="button"
    >
      <Text style={[styles.tabText, { color: active ? colors.foreground : colors.mutedForeground }]}>
        {label}
      </Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  list: { paddingHorizontal: 20, paddingTop: 4 },
  headerBlock: { gap: 22, paddingBottom: 14 },

  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingHorizontal: 14,
    height: 50,
  },
  searchInput: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, padding: 0 },

  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16 },
  noMatchTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15.5 },
  noMatchBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 19, marginTop: 4 },
  noMatchAction: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingVertical: 11,
    marginTop: 14,
  },
  noMatchActionText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },

  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 13,
  },
  resultIcon: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  resultLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  resultMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 2 },

  openBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 14,
  },
  openBannerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  openBannerSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },

  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16, marginBottom: 12 },
  topicGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  /*
   * TWO across, not three.
   *
   * `48.5%` rather than `50%` leaves room for the 10px gap without the second tile
   * wrapping to its own row — the classic two-column flex-wrap trap.
   *
   * The layout changed from a centred icon-above-label stack to a row: at three
   * across every label wrapped to two truncated lines with the icon squeezed above
   * it. Side by side, the label gets a readable line and the tile reads as
   * deliberate.
   */
  topicTile: {
    width: '48.5%',
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingVertical: 13,
    paddingHorizontal: 12,
    gap: 10,
  },
  topicIcon: { width: 34, height: 34, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  topicLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, flex: 1 },

  quickRow: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 16, paddingVertical: 15 },
  quickIndex: { fontFamily: 'Outfit_700Bold', fontSize: 14, width: 12, textAlign: 'center' },
  quickQuestion: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14, flex: 1 },

  contactGroup: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, overflow: 'hidden' },
  contactRow: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  contactIcon: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  contactTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  contactSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 1 },
  divider: { height: StyleSheet.hairlineWidth, marginLeft: 60 },

  casesHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  tabs: { flexDirection: 'row', borderRadius: 10, padding: 3, gap: 2, marginBottom: 12 },
  tab: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8 },
  tabText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },

  ticketRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 14,
  },
  ticketBody: { flex: 1, gap: 4 },
  ticketTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  ticketRef: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5 },
  badge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 12 },
  badgeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 10.5 },
  ticketSubject: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  ticketMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },

  loader: { marginTop: 30 },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 24, paddingHorizontal: 30 },
  emptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15.5 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, textAlign: 'center', lineHeight: 20 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 2 },
});
