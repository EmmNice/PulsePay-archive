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
import { BankLogo, CounterpartyLogo } from '@/components/CounterpartyLogo';

/** Active, Paused or Finished, as a small coloured chip. */
function StatusChip({ status }: { status: ScheduledTransfer['status'] }) {
  const colors = useColors();
  const tone =
    status === 'active' ? colors.success : status === 'paused' ? colors.warning : colors.mutedForeground;
  const label = status === 'active' ? 'Active' : status === 'paused' ? 'Paused' : status === 'completed' ? 'Finished' : 'Cancelled';
  return (
    <View style={[styles.chip, { backgroundColor: `${tone}1F` }]}>
      <View style={[styles.chipDot, { backgroundColor: tone }]} />
      <Text style={[styles.chipText, { color: tone }]}>{label}</Text>
    </View>
  );
}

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
          {list.map((s) => {
            const active = s.status === 'active';
            const live = active || s.status === 'paused';
            return (
              <View
                key={s.id}
                style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
                testID={`schedule-${s.id}`}
              >
                <View style={styles.itemTop}>
                  {s.kind === 'internal' ? (
                    <CounterpartyLogo spec={{ kind: 'pulsepay' }} size={44} />
                  ) : (
                    <BankLogo name={s.bankName ?? 'Bank'} code={s.bankCode} size={44} />
                  )}
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={1}>{s.recipientName ?? 'PulsePay user'}</Text>
                    <Text style={[styles.meta, { color: colors.mutedForeground }]} numberOfLines={1}>
                      {[s.kind === 'external' ? s.bankName : 'PulsePay', s.recipientAccount].filter(Boolean).join(' · ')}
                    </Text>
                  </View>
                  <View style={{ alignItems: 'flex-end', gap: 6 }}>
                    <Text style={[styles.amount, { color: colors.foreground }]}>{formatNaira(s.amount)}</Text>
                    <StatusChip status={s.status} />
                  </View>
                </View>

                <View style={[styles.details, { backgroundColor: colors.secondary }]}>
                  <View style={styles.detailRow}>
                    <Feather name="repeat" size={14} color={colors.mutedForeground} />
                    <Text style={[styles.detailText, { color: colors.foreground }]} numberOfLines={1}>{describeCadence(s)}</Text>
                  </View>
                  <View style={styles.detailRow}>
                    <Feather name="calendar" size={14} color={colors.mutedForeground} />
                    <Text style={[styles.detailText, { color: active ? colors.foreground : colors.mutedForeground }]} numberOfLines={1}>
                      {describeNextRun(s)}
                    </Text>
                  </View>
                </View>

                {s.lastOutcome && s.lastOutcome !== 'succeeded' && s.lastMessage ? (
                  <Text style={[styles.warn, { color: colors.warning }]}>Last payment: {s.lastMessage}</Text>
                ) : null}

                {live ? (
                  <View style={[styles.actionBar, { borderTopColor: colors.border }]}>
                    <TouchableOpacity
                      onPress={() => change.mutate({ id: s.id, action: active ? 'pause' : 'resume' })}
                      disabled={change.isPending}
                      style={styles.actionBtn}
                      accessibilityRole="button"
                      testID={`schedule-${s.id}-${active ? 'pause' : 'resume'}`}
                    >
                      <View style={[styles.actionIcon, { backgroundColor: `${colors.primaryFill}1F` }]}>
                        <Feather name={active ? 'pause' : 'play'} size={14} color={colors.primaryFill} />
                      </View>
                      <Text style={[styles.actionText, { color: colors.foreground }]}>{active ? 'Pause' : 'Resume'}</Text>
                    </TouchableOpacity>
                    <View style={[styles.actionDivider, { backgroundColor: colors.border }]} />
                    <TouchableOpacity
                      onPress={() => confirmCancel(s)}
                      disabled={change.isPending}
                      style={styles.actionBtn}
                      accessibilityRole="button"
                      testID={`schedule-${s.id}-cancel`}
                    >
                      <View style={[styles.actionIcon, { backgroundColor: `${colors.destructive}1F` }]}>
                        <Feather name="trash-2" size={14} color={colors.destructive} />
                      </View>
                      <Text style={[styles.actionText, { color: colors.destructive }]}>Cancel schedule</Text>
                    </TouchableOpacity>
                  </View>
                ) : null}
              </View>
            );
          })}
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
  card: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, paddingTop: 16, paddingHorizontal: 16, gap: 12, overflow: 'hidden' },
  itemTop: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  details: { borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, gap: 8 },
  detailRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  detailText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, flex: 1 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999 },
  chipDot: { width: 6, height: 6, borderRadius: 3 },
  chipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11 },
  actionBar: { flexDirection: 'row', alignItems: 'center', borderTopWidth: StyleSheet.hairlineWidth, marginHorizontal: -16 },
  actionBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 14 },
  actionIcon: { width: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  actionDivider: { width: StyleSheet.hairlineWidth, alignSelf: 'stretch', marginVertical: 10 },
  name: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  meta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: 2 },
  amount: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  warn: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  actionText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 40, paddingHorizontal: 24 },
  emptyTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  link: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});
