import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Linking,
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
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { Button } from '@/components/Button';
import { api, formatDate } from '@/lib/api';
import {
  partitionTickets,
  ticketStatusTone,
  type SupportTicket,
  type TicketTone,
} from '@/lib/supportLogic';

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
  const shown = tab === 'open' ? open : past;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="PulsePay Support" subtitle="Powered by PulseAssist" />

      <FlatList
        data={shown}
        keyExtractor={(t) => t.reference}
        contentContainerStyle={[styles.list, { paddingBottom: bottomPad + 24 }]}
        onRefresh={refetch}
        refreshing={isRefetching}
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            {/* The support chat. PulseAssist powers it; the customer chats with PulsePay Support. */}
            <TouchableOpacity
              style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
              onPress={() => router.push('/support/chat')}
              activeOpacity={0.7}
              accessibilityRole="button"
            >
              <View style={styles.chatCardHeader}>
                <View style={[styles.chatIcon, { backgroundColor: `${colors.primary}18` }]}>
                  <Feather name="message-circle" size={18} color={colors.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.cardTitle, { color: colors.foreground }]}>Chat with support</Text>
                  <Text style={[styles.chatSubtitle, { color: colors.mutedForeground }]}>
                    Get instant answers or escalate to our team
                  </Text>
                </View>
                <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
              </View>
            </TouchableOpacity>

            {/* Primary action */}
            <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Text style={[styles.cardTitle, { color: colors.foreground }]}>Something gone wrong?</Text>
              <Text style={[styles.cardBody, { color: colors.mutedForeground }]}>
                Report it and we'll open a case with a reference you can track. If it's about a
                specific payment, open that transaction and choose "Report a problem" — we'll attach
                the details for you.
              </Text>
              <Button
                title="Report an issue"
                onPress={() => router.push('/support/create')}
                icon={<Feather name="plus" size={16} color={colors.primaryForeground} />}
                style={{ marginTop: 14 }}
              />
            </View>

            {/* Cases header + tabs */}
            <View style={styles.casesHeader}>
              <Text style={[styles.sectionTitle, { color: colors.foreground }]}>My cases</Text>
              {tickets.length > 0 && (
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
              )}
            </View>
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
          isLoading ? (
            <ActivityIndicator style={styles.loader} color={colors.primary} />
          ) : isError ? (
            <View style={styles.empty}>
              <Feather name="wifi-off" size={38} color={colors.mutedForeground} />
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>Couldn't load your cases</Text>
              <TouchableOpacity onPress={() => refetch()}>
                <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={styles.empty}>
              <Feather name="inbox" size={38} color={colors.mutedForeground} />
              <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
                {tab === 'open'
                  ? 'You have no open cases.'
                  : 'Nothing here yet — resolved cases will appear in this tab.'}
              </Text>
            </View>
          )
        }
        ListFooterComponent={
          <TouchableOpacity
            style={[styles.emailRow, { borderColor: colors.border, backgroundColor: colors.card }]}
            onPress={() => Linking.openURL(`mailto:${SUPPORT_EMAIL}`)}
            accessibilityRole="button"
          >
            <View style={[styles.emailIcon, { backgroundColor: colors.muted }]}>
              <Feather name="mail" size={16} color={colors.mutedForeground} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={[styles.emailTitle, { color: colors.foreground }]}>Email us</Text>
              <Text style={[styles.emailSub, { color: colors.mutedForeground }]}>{SUPPORT_EMAIL}</Text>
            </View>
            <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
          </TouchableOpacity>
        }
      />
    </View>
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
      <Text
        style={[
          styles.tabText,
          { color: active ? colors.foreground : colors.mutedForeground },
        ]}
      >
        {label}
      </Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  list: { paddingHorizontal: 20, paddingTop: 4 },
  headerBlock: { gap: 18, paddingBottom: 12 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16 },
  chatCardHeader: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  chatIcon: { width: 38, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  chatSubtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  cardTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  cardBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20, marginTop: 6 },
  casesHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  tabs: { flexDirection: 'row', borderRadius: 10, padding: 3, gap: 2 },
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
  loader: { marginTop: 50 },
  empty: { alignItems: 'center', gap: 10, paddingVertical: 40, paddingHorizontal: 30 },
  emptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 2 },
  emailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 14,
    marginTop: 16,
  },
  emailIcon: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  emailTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  emailSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 1 },
});
