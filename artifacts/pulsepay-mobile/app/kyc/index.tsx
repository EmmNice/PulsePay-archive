import React from 'react';
import {
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Banner, ErrorState, Skeleton } from '@/components/StateViews';
import { formatNaira } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';
import {
  kycApi,
  milestoneStates,
  TIER_DISPLAY,
  type MilestoneState,
} from '@/lib/kyc';

/**
 * The KYC hub: where a customer sees what is verified, what is next, and what
 * each step is worth to them.
 *
 * Mirrors the web checklist so the two clients describe the same progress the same
 * way. The tier ceilings are shown next to each step because "verify your
 * identity" on its own is an instruction without a reason; "verify to send up to
 * ₦50,000 a day" is a reason.
 */
export default function KycHubScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();

  const statusQ = useQuery({
    queryKey: ['kyc-status'],
    queryFn: kycApi.status,
    // This endpoint self-heals tier drift server-side, so a fresh read after
    // returning from any step is what makes the checklist correct.
    staleTime: 0,
  });

  const status = statusQ.data;
  const { bvn, identity, address, tier, progress } = milestoneStates(status);
  const current = TIER_DISPLAY[tier];
  const next = tier < 3 ? TIER_DISPLAY[(tier + 1) as 1 | 2 | 3] : null;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Identity verification" subtitle={current.label} />

      <ScrollView
        contentContainerStyle={[
          styles.content,
          { paddingBottom: insets.bottom + 32 },
        ]}
        showsVerticalScrollIndicator={false}
      >
        {statusQ.isLoading ? (
          <View style={styles.loadingStack}>
            <Skeleton height={96} />
            <Skeleton height={74} />
            <Skeleton height={74} />
            <Skeleton height={74} />
          </View>
        ) : statusQ.isError ? (
          <ErrorState
            message={toUserMessage(statusQ.error, 'load')}
            onRetry={() => statusQ.refetch()}
          />
        ) : (
          <>
            {/* Progress + what the current tier allows */}
            <View
              style={[
                styles.progressCard,
                {
                  backgroundColor: colors.card,
                  borderColor: colors.border,
                  borderRadius: colors.radius,
                },
              ]}
            >
              <View style={styles.progressTop}>
                <Text style={[styles.tierLabel, { color: colors.foreground }]}>
                  {current.label}
                </Text>
                <Text style={[styles.tierStep, { color: colors.mutedForeground }]}>
                  Tier {tier} of 3
                </Text>
              </View>

              <View style={[styles.track, { backgroundColor: colors.muted }]}>
                <View
                  style={[
                    styles.trackFill,
                    {
                      backgroundColor: colors.primary,
                      width: `${Math.round(progress * 100)}%`,
                    },
                  ]}
                />
              </View>

              <View style={styles.limitRow}>
                <LimitCell label="Per transfer" value={current.perTransaction} />
                <LimitCell label="Daily" value={current.daily} />
                <LimitCell label="Balance cap" value={current.balanceCap} />
              </View>

              {next ? (
                <Text style={[styles.nextHint, { color: colors.mutedForeground }]}>
                  Reach {next.label} to send up to{' '}
                  {formatNaira(next.perTransaction)} per transfer.
                </Text>
              ) : (
                <Text style={[styles.nextHint, { color: colors.success }]}>
                  You have the highest limits available.
                </Text>
              )}
            </View>

            {status?.kycStatus === 'REJECTED' && status.kycRejectionReason ? (
              <Banner
                tone="error"
                title="Your address document was not accepted"
                message={status.kycRejectionReason}
              />
            ) : null}

            {status?.kycStatus === 'PENDING_REVIEW' ? (
              <Banner
                tone="info"
                title="Awaiting review"
                message="We have your address document. Reviews are usually completed within 24 hours."
              />
            ) : null}

            {status?.identityStatus === 'PENDING' ? (
              <Banner
                tone="info"
                title="Verification in progress"
                message="Your upgrade is being confirmed. This can take a few minutes — you do not need to submit it again."
              />
            ) : null}

            {status?.identityStatus === 'FAILED' && status.kycRejectionReason ? (
              <Banner
                tone="error"
                title="Your identity verification was not approved"
                message={`${status.kycRejectionReason}\n\nTap "Add a valid ID" below to correct and resubmit.`}
              />
            ) : null}

            <View style={styles.steps}>
              <Milestone
                state={bvn}
                index={1}
                title="Verify your BVN"
                description="Confirms who you are and unlocks transfers."
                onPress={() => router.push('/kyc/bvn')}
              />
              {/*
                The description names what to have ready. Tier 2 is a 9PSB wallet
                upgrade that needs five photos and an address, and discovering that
                on step 2 of 5 — with a utility bill in another room — is how a
                customer abandons verification half-finished.
              */}
              <Milestone
                state={identity}
                index={2}
                title="Add a valid ID"
                description="NIN, licence, voter's card or passport — with photos of it, your face, your signature and a utility bill."
                lockedHint="Verify your BVN first"
                onPress={() => router.push('/kyc/identity')}
              />
              <Milestone
                state={address}
                index={3}
                title="Confirm your address"
                description="Proof of address for the highest limits."
                lockedHint="Add a valid ID first"
                onPress={() => router.push('/kyc/address')}
              />
            </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}

function LimitCell({ label, value }: { label: string; value: number }) {
  const colors = useColors();
  return (
    <View style={styles.limitCell}>
      <Text style={[styles.limitLabel, { color: colors.mutedForeground }]}>
        {label}
      </Text>
      <Text style={[styles.limitValue, { color: colors.foreground }]}>
        {formatNaira(value)}
      </Text>
    </View>
  );
}

function Milestone({
  state,
  index,
  title,
  description,
  lockedHint,
  onPress,
}: {
  state: MilestoneState;
  index: number;
  title: string;
  description: string;
  lockedHint?: string;
  onPress: () => void;
}) {
  const colors = useColors();

  const config: Record<
    MilestoneState,
    { icon: keyof typeof Feather.glyphMap; tint: string; caption?: string }
  > = {
    verified: { icon: 'check', tint: colors.success, caption: 'Verified' },
    pending: { icon: 'clock', tint: colors.warning, caption: 'Under review' },
    rejected: { icon: 'alert-circle', tint: colors.destructive, caption: 'Resubmit' },
    action: { icon: 'arrow-right', tint: colors.primary },
    locked: { icon: 'lock', tint: colors.mutedForeground, caption: lockedHint },
  };
  const { icon, tint, caption } = config[state];

  // A locked step is not tappable: the backend rejects out-of-order submissions,
  // so letting it through would produce a guaranteed error instead of guidance.
  const interactive = state === 'action' || state === 'rejected';

  return (
    <TouchableOpacity
      disabled={!interactive}
      onPress={onPress}
      activeOpacity={0.7}
      style={[
        styles.milestone,
        {
          backgroundColor: colors.card,
          borderColor: colors.border,
          borderRadius: colors.radius,
          opacity: state === 'locked' ? 0.62 : 1,
        },
      ]}
      accessibilityRole="button"
      accessibilityState={{ disabled: !interactive }}
    >
      <View style={[styles.milestoneIcon, { backgroundColor: `${tint}18` }]}>
        {state === 'action' ? (
          <Text style={[styles.milestoneIndex, { color: tint }]}>{index}</Text>
        ) : (
          <Feather name={icon} size={17} color={tint} />
        )}
      </View>

      <View style={styles.milestoneBody}>
        <Text style={[styles.milestoneTitle, { color: colors.foreground }]}>
          {title}
        </Text>
        <Text
          style={[styles.milestoneDesc, { color: colors.mutedForeground }]}
          numberOfLines={2}
        >
          {description}
        </Text>
        {caption ? (
          <Text style={[styles.milestoneCaption, { color: tint }]}>{caption}</Text>
        ) : null}
      </View>

      {interactive ? (
        <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
      ) : null}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 16 },
  loadingStack: { gap: 12 },
  progressCard: {
    padding: 16,
    gap: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  progressTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  tierLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  tierStep: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  track: { height: 6, borderRadius: 3, overflow: 'hidden' },
  trackFill: { height: 6, borderRadius: 3 },
  limitRow: { flexDirection: 'row', gap: 12 },
  limitCell: { flex: 1, gap: 2 },
  limitLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  limitValue:{ fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  nextHint: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12.5,
    lineHeight: 18,
  },
  steps: { gap: 10 },
  milestone: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  milestoneIcon: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  milestoneIndex: { fontFamily: 'Outfit_700Bold', fontSize: 15 },
  milestoneBody: { flex: 1, gap: 2 },
  milestoneTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  milestoneDesc: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12.5,
    lineHeight: 17,
  },
  milestoneCaption: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11.5,
    marginTop: 2,
  },
});
