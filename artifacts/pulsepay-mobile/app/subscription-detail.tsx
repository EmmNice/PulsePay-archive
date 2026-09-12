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

  // No GET /api/subscriptions/:id exists, so the record is read from the list.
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

  /**
   * Stop billing, reversibly.
   *
   * This is what the toggle's OFF position should always have done. It used to call `cancel`,
   * because the server had no pause — so a customer who meant "skip this month" ended the
   * subscription, and could not restart it because resume refused a cancelled row. They had to
   * create a new one and pay a fresh first cycle.
   *
   * No confirmation modal, deliberately: pausing is reversible in one tap and asking "are you
   * sure?" for a reversible action is what trains people to dismiss the dialogue that appears for
   * the irreversible one.
   */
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
  /*
   * Prefer the server's cleaned fields, fall back to the local derivation.
   *
   * `GET /api/subscriptions` now sends `displayTitle` and `displayTarget` cleaned on read, which is
   * what fixes historical rows without a migration. The local fallback stays so a rolled-back
   * server — or a response still sitting in the query cache from an older build — renders a correct
   * line rather than nothing.
   */
  const displayName = subscriptionTitle(sub);
  const billerSummary = subscriptionTargetLine(sub as any);
  /*
   * The price as a customer should read it: the expected charge, and what it is made of. Falls back
   * to the stored amount alone when the server sends no fee fields, which is what this screen has
   * always shown. See `subscriptionChargeDisplay`.
   */
  const charge = subscriptionChargeDisplay(sub, formatNaira);
  /*
   * Auto-debit is on when the subscription is still being billed.
   *
   * Derived from `isActive` rather than tracked in local state, so the switch always reflects
   * what the server will actually do — a local boolean would drift the moment a cancel
   * mutation failed, leaving the switch off and the billing on.
   */
  const autoDebitOn = sub.isActive === true && sub.status !== 'CANCELLED';

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Subscription" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {/* Summary */}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.summaryTop}>
            {/*
              The biller's own mark, when this subscription actually buys something.

              `ProviderMark` always renders — a logo when it resolves, the brand's drawn
              wordmark tile when it does not — so there is never an empty square here.
              Rendered only for subscriptions with a biller: a standing commitment named
              "Rent" has no brand, and a generic placeholder would imply we are paying
              someone specific.
            */}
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
          {/*
            ── THE HERO FIGURE IS THE CHARGE, NOT THE STORED PACKAGE PRICE ────────
            This rendered `sub.amount` — ₦4,400.00 — directly above a Billing history list whose
            rows read ₦4,600.00. Both numbers were right: the stored amount is the package price and
            the charge adds the convenience fee, so an unqualified figure sat above fee-inclusive
            rows contradicting it.

            The two are deliberately NOT made equal. Forcing the hero up to ₦4,600 would misstate
            what the package costs, and forcing the history rows down to ₦4,400 would hide a fee
            that was really debited. Each figure is labelled instead: the hero is what leaves the
            wallet, and the caption names the package price and the fee it is made of.
          */}
          <Text style={[styles.amount, { color: colors.foreground }]}>{charge.headline}</Text>
          {charge.caption && (
            <Text style={[styles.chargeBreakdown, { color: colors.mutedForeground }]}>
              {charge.caption}
            </Text>
          )}
          {/*
            What the money actually buys. The name is free text the customer typed; this
            is derived from the stored biller target, so it says what will really happen.
          */}
          {billerSummary && (
            <Text style={[styles.billerSummary, { color: colors.mutedForeground }]} numberOfLines={2}>
              {billerSummary}
            </Text>
          )}
        </View>

        {/* Details */}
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

        {/* Past-due / suspended notice */}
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

        {/* Billing history */}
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
                        {/*
                          The raw `cycle` key is no longer shown.

                          It is an internal identifier that happens to look like a date —
                          `2026-09-02` — so rendering it beside the real attempt date produced
                          "Charged 2026-09-02 · attempt 1 · 1 Sept 2026": one row, two
                          different-looking dates, neither explained. A customer reading their
                          billing history cannot tell which one they were charged on, and the
                          answer is the second.

                          The date the money moved is what belongs here, formatted the same way
                          as every other date on this screen. The cycle it belonged to is an
                          implementation detail of the biller, not billing history.
                        */}
                        {/*
                          ── AND NEITHER IS `attempt`, WHICH IS THE ENGINE'S RETRY COUNTER ──────
                          This line read "attempt 1 · 9 Sept 2026". `attempt` exists so the dunning
                          ladder knows how many times it has tried; it means nothing to the person
                          reading it, and "attempt 1" faintly implies trouble on a row for a payment
                          that succeeded first time.

                          The OUTCOME goes here instead — the real one, per row. A failed or pending
                          attempt must never read as successful, so this is derived from the same
                          `outcome` the icon and the colour already come from rather than hardcoded.
                          The retry count is still available on the "Retries" row above, which is the
                          same fact in a form somebody can act on.

                          `formatReadableDate` gives "9 Sep 2026", matching every other date here.
                        */}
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

        {/*
          ── Auto-debit ─────────────────────────────────────────────────────────
          A switch, not a red block.

          The primary action was a solid `destructive` button reading "Cancel
          subscription" with a bin icon — the visual language of deleting an account, for
          what is usually a much smaller intent: "stop taking money for now". Presenting
          the reversible thing as irreversible makes customers avoid the control entirely
          and then complain about being charged.

          So the switch expresses the state (auto-debit on or off), and ending the
          subscription outright stays available as a quiet secondary link.

          ── The switch now PAUSES. It used to CANCEL. ────────────────────────────
          The note that used to sit here said turning the switch off "IS the cancel call —
          there is no separate pause on the server, and inventing one in the UI would mean
          a toggle that claims a state the backend does not have." That reasoning was
          sound and the conclusion was still wrong for the customer: a control that looks
          like a reversible toggle was performing an irreversible delete, and because
          resume only accepted SUSPENDED, flipping it back on was impossible. Somebody who
          meant "skip this month" had to create a new subscription and pay a fresh first
          cycle.

          The server has PAUSED now, so the toggle finally means what it looks like. The
          mandate survives a pause — the customer authorised this standing debit once, and
          pausing does not withdraw that consent, so resuming needs no new PIN. Cancelling
          does withdraw it, which is why it stays a separate, confirmed action.
        */}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.toggleRow}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={[styles.toggleTitle, { color: colors.foreground }]}>Auto-debit</Text>
              <Text style={[styles.toggleHint, { color: colors.mutedForeground }]}>
                {autoDebitOn
                  ? `We'll debit your wallet ${frequencyLabel(sub.frequency).toLowerCase()} and pay this automatically.`
                  : sub.status === 'CANCELLED'
                    ? 'Ended. Nothing further will be debited for this subscription.'
                    : /*
                       * Names the state as reversible, and says so in the same breath. "Stopped"
                       * read as final for something that is one tap from running again.
                       */
                      'Paused. Nothing will be debited until you turn this back on.'}
              </Text>
            </View>
            <Switch
              value={autoDebitOn}
              /*
                Off → PAUSE, not cancel: reversible, no confirmation, mandate intact. On → resume,
                which the server accepts for a customer pause and for a dunning suspension alike.
                The switch is disabled rather than firing a call that would 409.
              */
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

          {/*
            Why the switch cannot be turned back on. Without this the control is simply
            dead and the customer has no idea whether it is broken or refusing.
          */}
          {/*
            Only for a CANCELLED row now. It used to appear for every switched-off subscription,
            because every switched-off subscription had been cancelled — which is precisely the
            behaviour that has changed. Showing "this has ended, create a new one" to somebody who
            merely paused would send them to pay a first cycle they do not owe.
          */}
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

        {/*
          Ending it for good, as a secondary outline action rather than the loudest thing
          on the screen. Still confirmed by the modal — this one genuinely is not
          reversible.
        */}
        {canCancel(sub) && (
          /*
           * "Cancel Subscription", matching the confirm modal's own primary action below. It read
           * "End subscription" while the dialogue it opens says "Cancel subscription" — two names
           * for one action, one of them appearing only after the customer has already committed to
           * pressing it.
           */
          <Button
            title="Cancel Subscription"
            variant="outline"
            onPress={() => setShowCancel(true)}
          />
        )}
      </ScrollView>

      {/* Cancel confirm */}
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
  emptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16 },
  summaryTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  name: { fontFamily: 'Outfit_700Bold', fontSize: 20, textTransform: 'capitalize' },
  freq: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: 2 },
  billerSummary: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, marginTop: 6 },
  /*
   * The breakdown under the hero — "Expected: ₦4,400.00 package + ₦200.00 fee". Annotates the
   * figure above it, so it is deliberately quieter than `billerSummary`, which says what is bought.
   */
  chargeBreakdown: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 6 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 14 },
  toggleTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15.5 },
  toggleHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18, marginTop: 3 },
  badge: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 14 },
  badgeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5 },
  amount:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 30, letterSpacing: -0.5, marginTop: 14 },
  detailRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 12 },
  detailLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  detailValue: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5, flexShrink: 1, textAlign: 'right' },
  notice: { flexDirection: 'row', gap: 10, borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 14 },
  noticeText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15, marginBottom: 4 },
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
  confirmTitle: { fontFamily: 'Outfit_700Bold', fontSize: 18 },
  confirmText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20 },
  confirmActions: { flexDirection: 'row', gap: 10, marginTop: 10 },
});

/*
 * ── FRESH ON RE-ENTRY ────────────────────────────────────────────────────────
 *
 * The screen above is unchanged; it is simply no longer the default export. The wrapper keys it on
 * `useScreenInstance`, so leaving the route discards the instance and coming back mounts a new one
 * with no leftover error, no half-filled form, no open sheet and no stale spinner.
 *
 * A remount rather than a reset function, because a reset function is a hand-maintained list of
 * fields and the day somebody adds one and forgets the list is the day the bug returns. See the
 * hook's docblock for why the trigger is route departure and not blur.
 */
export default function SubscriptionDetailScreenRoute() {
  return <SubscriptionDetailScreen key={useScreenInstance('/subscription-detail')} />;
}
