import React, { useMemo } from 'react';
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { SupportTicketRow } from '@/components/SupportTicketRow';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api } from '@/lib/api';
import { partitionTickets, type SupportTicket } from '@/lib/supportLogic';
import { useManualRefresh } from '@/lib/useManualRefresh';

/**
 * Every support case the customer has raised.
 *
 * ## Why this screen exists
 *
 * "My feedback" used to be an inline list on the support home, showing three cases with a
 * More/Less toggle that expanded in place. That made the home screen grow without bound for a
 * customer who had raised a few things, pushing "Help you may need" and the live-chat button off
 * the bottom — and it put a list nobody was looking for in the middle of a screen people open to
 * DO something.
 *
 * It is now one row on the home screen with a count, and this is where the list lives. The same
 * amount of tapping to read a case, and the home screen is a fixed height again.
 *
 * ## Open cases first, and labelled
 *
 * `partitionTickets` already splits them, and the split is the useful ordering: an open case is
 * something the customer is waiting on, a closed one is a record. Most-recent-first within each
 * group, as the server returns them. The two groups are headed rather than merely separated,
 * because "Closed" arriving without warning halfway down a list reads as the end of the list.
 */
export default function SupportTicketsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();

  /*
   * The SAME key and shape as the support home screen, deliberately.
   *
   * The home row shows a count, this screen shows the list, and they must never disagree. Sharing
   * the cache entry also means the list is already there when the row is tapped — a second key would
   * refetch and show a spinner for data the app was holding a moment earlier.
   */
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['support', 'tickets'],
    queryFn: () => api.get<{ tickets: SupportTicket[] }>('/api/support/tickets'),
    retry: 1,
  });

  /*
   * The spinner belongs to the pull, not to the poll. See `lib/useManualRefresh.ts` — this shares a
   * cache entry with the support home screen, which polls it every 20 seconds, so `isRefetching`
   * here was being driven by a timer on another screen.
   */
  const manual = useManualRefresh(refetch);

  const tickets = data?.tickets ?? [];
  const { open, past } = useMemo(() => partitionTickets(tickets), [tickets]);
  const openCase = (reference: string) =>
    router.push({ pathname: '/support/[reference]', params: { reference } });

  const group = (title: string, rows: SupportTicket[]) =>
    rows.length === 0 ? null : (
      <View style={styles.section} key={title}>
        <Text style={[styles.sectionTitle, { color: colors.mutedForeground }]}>{title}</Text>
        <View style={[styles.group, { backgroundColor: colors.card, borderColor: colors.border }]}>
          {rows.map((t, i) => (
            <View key={t.reference}>
              {i > 0 ? <View style={[styles.divider, { backgroundColor: colors.border }]} /> : null}
              <SupportTicketRow ticket={t} onPress={openCase} />
            </View>
          ))}
        </View>
      </View>
    );

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="My feedback" subtitle="Everything you've raised with us" />

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        refreshControl={
          <RefreshControl
            refreshing={manual.refreshing}
            onRefresh={manual.onRefresh}
            tintColor={colors.primary}
          />
        }
        showsVerticalScrollIndicator={false}
      >
        {isLoading && tickets.length === 0 ? (
          <ActivityIndicator style={{ marginTop: 28 }} color={colors.primary} />
        ) : isError && tickets.length === 0 ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
              Couldn't load your cases.
            </Text>
            <TouchableOpacity onPress={() => refetch()} accessibilityRole="button">
              <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : tickets.length === 0 ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
              You haven't raised anything yet. Pick a topic on the support screen, or start a live
              chat.
            </Text>
          </View>
        ) : (
          <>
            {group('Open', open)}
            {group('Closed', past)}
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 8, gap: 20 },
  section: { gap: 8 },
  sectionTitle: { fontSize: 12, fontWeight: '700', letterSpacing: 0.6, textTransform: 'uppercase' },
  group: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  divider: { height: StyleSheet.hairlineWidth, marginLeft: 16 },
  card: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, padding: 16, gap: 10 },
  emptyText: { fontSize: 14, lineHeight: 20 },
  retry: { fontSize: 14, fontWeight: '700' },
});
