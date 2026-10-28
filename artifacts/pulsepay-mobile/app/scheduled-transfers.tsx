import React from 'react';
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { CalendarArt } from '@/components/CalendarArt';
import { api, formatNaira } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';
import { appAlert } from '@/lib/appDialog';
import { describeCadence, describeNextRun, type ScheduledTransfer } from '@/lib/scheduledTransfers';

export const SCHEDULED_TRANSFERS_KEY = ['scheduled-transfers'] as const;

/**
 * Scheduled transfers: every schedule with its next date, and pause, resume or cancel on each.
 * Changing a schedule moves no money, so it needs no PIN.
 */
export default function ScheduledTransfersScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: SCHEDULED_TRANSFERS_KEY,
    queryFn: () => api.get<ScheduledTransfer[]>('/api/scheduled-transfers'),
  });

  const change = useMutation({
    mutationFn: ({ id, action }: { id: number; action: 'pause' | 'resume' | 'cancel' }) =>
      api.post<ScheduledTransfer>(`/api/scheduled-transfers/${id}/${action}`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: SCHEDULED_TRANSFERS_KEY }),
    onError: (e) => appAlert('Could not change the schedule', toUserMessage(e, 'generic')),
  });

  const confirmCancel = (s: ScheduledTransfer) =>
    appAlert('Cancel this schedule?', `No more payments of ${formatNaira(s.amount)} will go to ${s.recipientName ?? 'this person'}.`, [
      { text: 'Keep it', style: 'cancel' },
      { text: 'Cancel schedule', style: 'destructive', onPress: () => change.mutate({ id: s.id, action: 'cancel' }) },
    ]);

  const list = q.data ?? [];

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Scheduled Transfers" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        refreshControl={<RefreshControl refreshing={q.isRefetching} onRefresh={() => void q.refetch()} tintColor={colors.primary} />}
      >
        <View style={styles.hero}>
          <CalendarArt size={list.length ? 120 : 176} />
          <Text style={[styles.heroTitle, { color: colors.foreground }]}>Pay on time, every time</Text>
          <Text style={[styles.heroText, { color: colors.mutedForeground }]}>
            Send money to any bank account on the date you choose, once or on repeat.
          </Text>
        </View>
        <Button title="Schedule a transfer" onPress={() => router.push('/schedule-transfer')} testID="schedule-new" />

        {q.isLoading ? (
          <ActivityIndicator style={{ marginTop: 40 }} color={colors.primary} />
        ) : q.isError ? (
          <View style={styles.empty}>
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>We couldn&apos;t load your schedules.</Text>
            <TouchableOpacity onPress={() => void q.refetch()}><Text style={[styles.link, { color: colors.primary }]}>Try again</Text></TouchableOpacity>
          </View>
        ) : list.length === 0 ? null : (
          <>
          <Text style={[styles.section, { color: colors.mutedForeground }]}>Your schedules</Text>
          <View style={[styles.group, { backgroundColor: colors.card, borderColor: colors.border }]}>
            {list.map((s, i) => (
              <View
                key={s.id}
                style={[styles.item, i < list.length - 1 && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border }]}
                testID={`schedule-${s.id}`}
              >
                <View style={styles.itemTop}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={1}>{s.recipientName ?? 'PulsePay user'}</Text>
                    <Text style={[styles.meta, { color: colors.mutedForeground }]} numberOfLines={1}>
                      {[s.kind === 'external' ? s.bankName : 'PulsePay', s.recipientAccount].filter(Boolean).join(' · ')}
                    </Text>
                    <Text style={[styles.meta, { color: colors.mutedForeground }]} numberOfLines={1}>{describeCadence(s)}</Text>
                  </View>
                  <Text style={[styles.amount, { color: colors.foreground }]}>{formatNaira(s.amount)}</Text>
                </View>
                <Text style={[styles.next, { color: s.status === 'active' ? colors.foreground : colors.mutedForeground }]}>{describeNextRun(s)}</Text>
                {s.lastOutcome && s.lastOutcome !== 'succeeded' && s.lastMessage ? (
                  <Text style={[styles.warn, { color: colors.warning }]}>Last payment: {s.lastMessage}</Text>
                ) : null}
                {s.status === 'active' || s.status === 'paused' ? (
                  <View style={styles.actions}>
                    <TouchableOpacity
                      onPress={() => change.mutate({ id: s.id, action: s.status === 'active' ? 'pause' : 'resume' })}
                      disabled={change.isPending}
                      style={[styles.action, { borderColor: colors.border }]}
                      accessibilityRole="button"
                    >
                      <Feather name={s.status === 'active' ? 'pause' : 'play'} size={14} color={colors.foreground} />
                      <Text style={[styles.actionText, { color: colors.foreground }]}>{s.status === 'active' ? 'Pause' : 'Resume'}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={() => confirmCancel(s)}
                      disabled={change.isPending}
                      style={[styles.action, { borderColor: colors.border }]}
                      accessibilityRole="button"
                    >
                      <Feather name="x" size={14} color={colors.destructive} />
                      <Text style={[styles.actionText, { color: colors.destructive }]}>Cancel</Text>
                    </TouchableOpacity>
                  </View>
                ) : null}
              </View>
            ))}
          </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 8, gap: 16 },
  hero: { alignItems: 'center', gap: 8, paddingTop: 8, paddingHorizontal: 16 },
  heroTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20, textAlign: 'center', marginTop: 4 },
  heroText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  section: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, marginTop: 8, marginBottom: -6 },
  group: { borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  item: { padding: 16, gap: 6 },
  itemTop: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  name: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  meta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: 2 },
  amount: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  next: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  warn: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  actions: { flexDirection: 'row', gap: 8, marginTop: 6 },
  action: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: StyleSheet.hairlineWidth, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  actionText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 40, paddingHorizontal: 24 },
  emptyTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  link: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});
