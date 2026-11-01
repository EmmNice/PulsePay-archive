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

export default function SupportTicketsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['support', 'tickets'],
    queryFn: () => api.get<{ tickets: SupportTicket[] }>('/api/support/tickets'),
    retry: 1,
  });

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
      <ScreenHeader title="Cases" subtitle="Track everything you've reported" />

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
              You haven't reported anything yet. To report a payment, open it from your
              transactions and tap Report.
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
