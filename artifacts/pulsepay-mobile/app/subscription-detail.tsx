import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { Button } from '@/components/Button';
import { ProviderMark } from '@/components/ProviderMark';
import { api, ApiError, formatDate, formatNaira } from '@/lib/api';
import { formatReadableDate } from '@/lib/displayFormatters';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import {
  attemptOutcomeLabel,
  attemptRowMeta,
  attemptSucceeded,
  canCancel,
  canPause,
  canResume,
  frequencyLabel,
  subscriptionBrandMark,
  subscriptionChargeDisplay,
  subscriptionStatusPresentation,
  subscriptionTargetLine,
  subscriptionTitle,
  type BillingAttempt,
  type Subscription,
  type SubscriptionTone,
} from '@/lib/subscriptionsLogic';

function toneColor(tone: SubscriptionTone, colors: ReturnType<typeof useColors>): string {
  if (tone === 'success') return colors.success;
  if (tone === 'warning') return colors.warning;
  if (tone === 'destructive') return colors.destructive;
  return colors.mutedForeground;
}

const SUBS_KEY = ['subscriptions'] as const;

function SubscriptionDetailScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const { id } = useLocalSearchParams<{ id: string }>();
  const subId = Number(id);
  const [showCancel, setShowCancel] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const listQ = useQuery({
    queryKey: SUBS_KEY,
    queryFn: () => api.get<Subscription[]>('/api/subscriptions'),
    retry: 1,
  });
  const sub = useMemo(() => (listQ.data ?? []).find((s) => s.id === subId), [listQ.data, subId]);

  const attemptsQ = useQuery({
    queryKey: ['subscription', subId, 'attempts'],
    queryFn: () => api.get<BillingAttempt[]>(`/api/subscriptions/${subId}/attempts`),
    enabled: Number.isFinite(subId) && subId > 0,
    retry: 1,
  });

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: SUBS_KEY });
    qc.invalidateQueries({ queryKey: ['subscription', subId, 'attempts'] });
  };
  const onError = (e: unknown) =>
    setActionError(e instanceof ApiError ? e.message : 'Something went wrong. Please try again.');

  const cancel = useMutation({
    mutationFn: () => api.delete(`/api/subscriptions/${subId}`),
    onSuccess: () => {
      setShowCancel(false);
      setActionError(null);
      invalidate();
      qc.invalidateQueries({ queryKey: ['wallet'] });
    },
    onError,
  });

  const resume = useMutation({
    mutationFn: () => api.post(`/api/subscriptions/${subId}/resume`),
    onSuccess: () => {
      setActionError(null);
      invalidate();
    },
    onError,
  });

  const pause = useMutation({
    mutationFn: () => api.post(`/api/subscriptions/${subId}/pause`),
    onSuccess: () => {
      setActionError(null);
      invalidate();
    },
    onError,
  });

  if (listQ.isLoading) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Subscription" />
        <ActivityIndicator style={styles.loader} color={colors.primary} />
      </View>
    );
  }

  if (!sub) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Subscription" />
        <View style={styles.empty}>
          <Feather name="alert-circle" size={38} color={colors.mutedForeground} />
          <Text style={[styles.emptyTitle, { color: colors.foreground }]}>Subscription not found</Text>
          <Button title="Back to subscriptions" onPress={() => router.replace('/subscriptions')} style={{ marginTop: 8 }} />
        </View>
      </View>
    );
  }

  const status = subscriptionStatusPresentation(sub);
  const tone = toneColor(status.tone, colors);
  const attempts = attemptsQ.data ?? [];

  const brandMark = subscriptionBrandMark((sub as any).billerKind, (sub as any).billerParams);
  const displayName = subscriptionTitle(sub);
  const billerSummary = subscriptionTargetLine(sub as any);
  const charge = subscriptionChargeDisplay(sub, formatNaira);
  const autoDebitOn = sub.isActive === true && sub.status !== 'CANCELLED';

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Subscription" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.summaryTop}>
            {}
            {brandMark && (
              <ProviderMark id={brandMark.id} kind={brandMark.kind} size={44} />
            )}
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={2}>{displayName}</Text>
              <Text style={[styles.freq, { color: colors.mutedForeground }]}>
                {frequencyLabel(sub.frequency)}
              </Text>
            </View>
            <View style={[styles.badge, { backgroundColor: `${tone}18` }]}>
              <Text style={[styles.badgeText, { color: tone }]}>{status.label}</Text>
            </View>
          </View>
          {}
          <Text style={[styles.amount, { color: colors.foreground }]}>{charge.headline}</Text>
          {charge.caption && (
            <Text style={[styles.chargeBreakdown, { color: colors.mutedForeground }]}>
              {charge.caption}
            </Text>
          )}
          {}
          {billerSummary && (
            <Text style={[styles.billerSummary, { color: colors.mutedForeground }]} numberOfLines={2}>
              {billerSummary}
            </Text>
          )}
        </View>

        {}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <DetailRow label="Next payment" value={formatDate(sub.nextPaymentDate)} colors={colors} />
          {!!sub.lastChargedAt && (
            <DetailRow label="Last charged" value={formatDate(sub.lastChargedAt)} colors={colors} />
          )}
          {sub.status === 'PAST_DUE' && sub.nextRetryAt && (
            <DetailRow label="Next retry" value={formatDate(sub.nextRetryAt)} colors={colors} />
          )}
          {typeof sub.retryCount === 'number' && sub.retryCount > 0 && (
            <DetailRow label="Retries" value={String(sub.retryCount)} colors={colors} />
          )}
          {!!sub.lastFailureReason && (
            <DetailRow label="Last issue" value={sub.lastFailureReason} colors={colors} last />
          )}
        </View>

        {}
        {(sub.status === 'PAST_DUE' || sub.status === 'SUSPENDED') && (
          <View style={[styles.notice, { backgroundColor: `${colors.warning}12`, borderColor: `${colors.warning}40` }]}>
            <Feather name="alert-triangle" size={16} color={colors.warning} />
            <Text style={[styles.noticeText, { color: colors.foreground }]}>
              {sub.status === 'SUSPENDED'
                ? 'Billing was suspended after repeated failed charges. Resume it once your wallet is funded — the next cycle starts fresh, with no back-charge.'
                : 'A recent charge failed for want of funds. We\u2019ll retry automatically; top up your wallet to avoid suspension.'}
            </Text>
          </View>
        )}

        {}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Billing history</Text>
          {attemptsQ.isLoading ? (
            <ActivityIndicator style={{ marginVertical: 16 }} color={colors.primary} />
          ) : attempts.length === 0 ? (
            <Text style={[styles.emptyHistory, { color: colors.mutedForeground }]}>
              No billing attempts recorded yet.
            </Text>
          ) : (
            <View style={styles.historyList}>
              {attempts.map((a, i) => {
                const ok = attemptSucceeded(a.outcome);
                const c = ok ? colors.success : colors.destructive;
                return (
                  <View
                    key={`${a.cycle}-${a.attempt}-${i}`}
                    style={[
                      styles.historyRow,
                      i < attempts.length - 1 && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
                    ]}
                  >
                    <View style={[styles.historyIcon, { backgroundColor: `${c}18` }]}>
                      <Feather name={ok ? 'check' : 'x'} size={13} color={c} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.historyOutcome, { color: colors.foreground }]}>
                        {attemptOutcomeLabel(a.outcome)}
                      </Text>
                      <Text style={[styles.historyMeta, { color: colors.mutedForeground }]}>
                        {}
                        {}
                        {attemptRowMeta(a, formatReadableDate)}
                      </Text>
                    </View>
                    <Text style={[styles.historyAmount, { color: colors.foreground }]}>
                      {formatNaira(Number(a.amount))}
                    </Text>
                  </View>
                );
              })}
            </View>
          )}
        </View>

        {actionError && <Text style={[styles.error, { color: colors.destructive }]}>{actionError}</Text>}

        {}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.toggleRow}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={[styles.toggleTitle, { color: colors.foreground }]}>Auto-debit</Text>
              <Text style={[styles.toggleHint, { color: colors.mutedForeground }]}>
                {autoDebitOn
                  ? `We'll debit your wallet ${frequencyLabel(sub.frequency).toLowerCase()} and pay this automatically.`
                  : sub.status === 'CANCELLED'
                    ? 'Ended. Nothing further will be debited for this subscription.'
                    :
                      'Paused. Nothing will be debited until you turn this back on.'}
              </Text>
            </View>
            <Switch
              value={autoDebitOn}
              onValueChange={(next) => {
                if (!next) { if (canPause(sub)) pause.mutate(); return; }
                if (canResume(sub)) resume.mutate();
              }}
              disabled={
                cancel.isPending ||
                resume.isPending ||
                pause.isPending ||
                (autoDebitOn ? !canPause(sub) : !canResume(sub))
              }
              trackColor={{ false: colors.muted, true: colors.primary }}
              thumbColor={colors.background}
              ios_backgroundColor={colors.muted}
              accessibilityLabel="Auto-debit"
            />
          </View>

          {}
          {}
          {!autoDebitOn && !canResume(sub) && (
            <Text style={[styles.toggleHint, { color: colors.mutedForeground }]}>
              This subscription has ended. Create a new one to start it again.
            </Text>
          )}
        </View>

        {canResume(sub) && (
          <Button
            title="Resume subscription"
            onPress={() => resume.mutate()}
            loading={resume.isPending}
            icon={<Feather name="play" size={16} color={colors.primaryForeground} />}
          />
        )}

        {}
        {canCancel(sub) && (
          <Button
            title="Cancel Subscription"
            variant="outline"
            onPress={() => setShowCancel(true)}
          />
        )}
      </ScrollView>

      {}
      <Modal visible={showCancel} transparent animationType="fade" onRequestClose={() => setShowCancel(false)}>
        <View style={styles.confirmBackdrop}>
          <View style={[styles.confirmBox, { backgroundColor: colors.background }]}>
            <Text style={[styles.confirmTitle, { color: colors.foreground }]}>Cancel this subscription?</Text>
            <Text style={[styles.confirmText, { color: colors.mutedForeground }]}>
              No further payments will be taken. Any payment already in progress will still complete.
            </Text>
            <View style={styles.confirmActions}>
              <Button title="Keep it" variant="ghost" onPress={() => setShowCancel(false)} style={{ flex: 1 }} />
              <Button
                title="Cancel subscription"
                variant="destructive"
                onPress={() => cancel.mutate()}
                loading={cancel.isPending}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

function DetailRow({
  label,
  value,
  colors,
  last,
}: {
  label: string;
  value: string;
  colors: ReturnType<typeof useColors>;
  last?: boolean;
}) {
  return (
    <View
      style={[
        styles.detailRow,
        !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
      ]}
    >
      <Text style={[styles.detailLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={[styles.detailValue, { color: colors.foreground }]} numberOfLines={2}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 60 },
  content: { paddingHorizontal: 20, paddingTop: 4, gap: 14 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 60, paddingHorizontal: 40 },
  emptyTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16 },
  summaryTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  name: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20, textTransform: 'capitalize' },
  freq: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: 2 },
  billerSummary: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, marginTop: 6 },
  chargeBreakdown: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 6 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 14 },
  toggleTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15.5 },
  toggleHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18, marginTop: 3 },
  badge: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 14 },
  badgeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5 },
  amount:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 30, letterSpacing: 0, marginTop: 14 },
  detailRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 12 },
  detailLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  detailValue: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5, flexShrink: 1, textAlign: 'right' },
  notice: { flexDirection: 'row', gap: 10, borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 14 },
  noticeText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  sectionTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginBottom: 4 },
  emptyHistory: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, paddingVertical: 12 },
  historyList: { marginTop: 4 },
  historyRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12 },
  historyIcon: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  historyOutcome: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  historyMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: 2 },
  historyAmount:{ fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  confirmBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', paddingHorizontal: 32 },
  confirmBox: { borderRadius: 20, padding: 22, gap: 10 },
  confirmTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  confirmText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20 },
  confirmActions: { flexDirection: 'row', gap: 10, marginTop: 10 },
});

export default function SubscriptionDetailScreenRoute() {
  return <SubscriptionDetailScreen key={useScreenInstance('/subscription-detail')} />;
}
