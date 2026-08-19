import React, { useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import { api } from '@/lib/api';
import {
  formatNgn,
  howItWorksSteps,
  paidTotalLabel,
  payoutExplainer,
  referralDisplay,
  referralShareLink,
  referralShareMessage,
  reviewNotice,
  rewardHeadline,
  type ReferralInfo,
} from '@/lib/referralsLogic';

/**
 * Refer & Earn.
 *
 * ## The copy this replaces was promising the wrong reward
 *
 * The hero said "Invite friends, earn rewards", a stat card headlined a
 * free-transfer-token count, and the closing note said rewards "are credited
 * automatically" — describing three free transfers to the referrer only. The
 * reward is now ₦500 CASH to the customer AND ₦500 to their friend, and payout
 * is reviewed before crediting, so "automatically" was doubly wrong: wrong
 * reward, and wrong about the timing.
 *
 * Every figure and every amount comes from GET /api/user/referral so this screen
 * cannot drift from what the server will actually pay.
 */

export default function ReferralsScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [copied, setCopied] = useState(false);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['referral'],
    queryFn: () => api.get<ReferralInfo>('/api/user/referral'),
    retry: 1,
    staleTime: 30_000,
  });

  const info = referralDisplay(data);
  const link = referralShareLink(data, info.code);
  const notice = reviewNotice(info);

  const handleCopy = async () => {
    if (!info.code) return;
    await Clipboard.setStringAsync(info.code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleShare = async () => {
    if (!info.code) return;
    try {
      await Share.share({
        message: referralShareMessage(info.code, link, info.rewardPerSideNgn),
        title: 'Join PulsePay',
      });
    } catch {
      // User dismissed the sheet — not an error.
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back} accessibilityLabel="Close">
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Refer & Earn</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={[styles.content, { paddingTop: 28 }]} showsVerticalScrollIndicator={false}>
        {/* Hero */}
        <View style={styles.hero}>
          <View style={[styles.heroIcon, { backgroundColor: `${colors.primary}18` }]}>
            <Feather name="gift" size={44} color={colors.primary} />
          </View>
          <Text style={[styles.heroTitle, { color: colors.foreground }]}>
            {rewardHeadline(info.rewardPerSideNgn)}
          </Text>
          <Text style={[styles.heroSub, { color: colors.mutedForeground }]}>
            Share your code. When a friend verifies their BVN and funds{' '}
            {formatNgn(info.fundingThresholdNgn)}, you each get {formatNgn(info.rewardPerSideNgn)} cash in
            your PulsePay wallet.
          </Text>
        </View>

        {isLoading ? (
          <ActivityIndicator style={{ marginTop: 20 }} color={colors.primary} />
        ) : isError ? (
          <View style={styles.errorBlock}>
            <Feather name="wifi-off" size={36} color={colors.mutedForeground} />
            <Text style={[styles.errorText, { color: colors.foreground }]}>Couldn't load your rewards</Text>
            <TouchableOpacity onPress={() => refetch()}>
              <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : !info.hasCode ? (
          <Text style={[styles.noCode, { color: colors.mutedForeground }]}>No referral code found.</Text>
        ) : (
          <>
            {/* Real naira totals from the API — paid, awaiting review, invited. */}
            <View style={styles.statsRow}>
              <StatCard
                icon="dollar-sign"
                value={formatNgn(info.paidNgn)}
                label="Paid to you"
                tint={colors.success}
                colors={colors}
              />
              <StatCard
                icon="clock"
                value={formatNgn(info.earnedNgn)}
                label="Awaiting review"
                tint={colors.warning}
                colors={colors}
              />
              <StatCard
                icon="users"
                value={String(info.pending)}
                label="Not yet qualified"
                tint={colors.primary}
                colors={colors}
              />
            </View>

            {/* Code */}
            <View style={[styles.codeBox, { backgroundColor: `${colors.primary}10`, borderColor: colors.primary }]}>
              <Text style={[styles.codeLabel, { color: colors.mutedForeground }]}>Your referral code</Text>
              <Text style={[styles.code, { color: colors.primary }]}>{info.code}</Text>
              <View style={[styles.tokenPill, { backgroundColor: `${colors.success}18` }]}>
                <Text style={[styles.tokenPillText, { color: colors.success }]}>
                  {paidTotalLabel(info.paidNgn)}
                </Text>
              </View>
            </View>

            <View style={styles.btns}>
              <Button
                title={copied ? 'Copied!' : 'Copy code'}
                variant="outline"
                style={styles.halfBtn}
                icon={<Feather name={copied ? 'check' : 'copy'} size={16} color={colors.primary} />}
                onPress={handleCopy}
              />
              <Button
                title="Share"
                style={styles.halfBtn}
                icon={<Feather name="share-2" size={16} color={colors.primaryForeground} />}
                onPress={handleShare}
              />
            </View>

            {/* Link */}
            <View style={[styles.linkBox, { backgroundColor: colors.muted }]}>
              <Text style={[styles.linkLabel, { color: colors.mutedForeground }]}>Referral link</Text>
              <Text style={[styles.link, { color: colors.primary }]} numberOfLines={1}>{link}</Text>
            </View>

            {/*
              * A reward sitting in `earned` has qualified and is queued for
              * review, not failed. Saying so is the whole point of this block.
              */}
            {notice && (
              <View style={[styles.noticeBox, { backgroundColor: `${colors.warning}14`, borderColor: `${colors.warning}40` }]}>
                <Feather name="clock" size={14} color={colors.warning} />
                <Text style={[styles.noticeText, { color: colors.foreground }]}>{notice}</Text>
              </View>
            )}

            <Text style={[styles.rewardsNote, { color: colors.mutedForeground }]}>
              {payoutExplainer(info.rewardPerSideNgn, info.fundingThresholdNgn)}
            </Text>
          </>
        )}

        {/* How it works */}
        <View style={styles.howSection}>
          <Text style={[styles.howTitle, { color: colors.foreground }]}>How it works</Text>
          {howItWorksSteps(info.rewardPerSideNgn, info.fundingThresholdNgn).map((text, i) => (
            <View key={text} style={styles.step}>
              <View style={[styles.stepNum, { backgroundColor: colors.primaryFill }]}>
                <Text style={[styles.stepNumText, { color: colors.primaryForeground }]}>{i + 1}</Text>
              </View>
              <Text style={[styles.stepText, { color: colors.foreground }]}>{text}</Text>
            </View>
          ))}
        </View>

        <View style={{ height: Platform.OS === 'web' ? 34 : insets.bottom + 40 }} />
      </ScrollView>
    </View>
  );
}

function StatCard({
  icon,
  value,
  label,
  tint,
  colors,
}: {
  icon: keyof typeof Feather.glyphMap;
  value: string;
  label: string;
  tint: string;
  colors: ReturnType<typeof useColors>;
}) {
  return (
    <View style={[styles.statCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
      <View style={[styles.statIcon, { backgroundColor: `${tint}18` }]}>
        <Feather name={icon} size={15} color={tint} />
      </View>
      <Text style={[styles.statValue, { color: colors.foreground }]}>{value}</Text>
      <Text style={[styles.statLabel, { color: colors.mutedForeground }]} numberOfLines={2}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { paddingHorizontal: 24, gap: 22 },
  hero: { alignItems: 'center', gap: 10 },
  heroIcon: { width: 92, height: 92, borderRadius: 28, alignItems: 'center', justifyContent: 'center' },
  heroTitle: { fontFamily: 'Outfit_700Bold', fontSize: 21, letterSpacing: -0.5, textAlign: 'center' },
  heroSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  errorBlock: { alignItems: 'center', gap: 8, paddingVertical: 20 },
  errorText: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, marginTop: 2 },
  statsRow: { flexDirection: 'row', gap: 10 },
  statCard: { flex: 1, borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 12, alignItems: 'center', gap: 6 },
  statIcon: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  statValue: { fontFamily: 'Outfit_700Bold', fontSize: 20 },
  statLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11, textAlign: 'center', lineHeight: 14 },
  codeBox: { alignItems: 'center', padding: 20, borderWidth: 1.5, borderRadius: 16, gap: 6 },
  codeLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  code: { fontFamily: 'Outfit_700Bold', fontSize: 28, letterSpacing: 4 },
  tokenPill: { paddingHorizontal: 12, paddingVertical: 4, borderRadius: 20, marginTop: 4 },
  tokenPillText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
  btns: { flexDirection: 'row', gap: 12 },
  halfBtn: { flex: 1 },
  linkBox: { padding: 12, gap: 4, borderRadius: 12 },
  linkLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  link: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  rewardsNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17, textAlign: 'center' },
  noticeBox: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, padding: 12, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  noticeText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17 },
  noCode: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center' },
  howSection: { gap: 12 },
  howTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  step: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  stepNum: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  stepNumText: { fontFamily: 'Outfit_700Bold', fontSize: 14 },
  stepText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, flex: 1 },
});
