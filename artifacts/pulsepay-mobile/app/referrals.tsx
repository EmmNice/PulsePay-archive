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
import { useScreenInstance } from '@/hooks/useScreenInstance';
import {
  howItWorksSteps,
  paidTotalLabel,
  payoutExplainer,
  qualifyingCriteria,
  referralDisplay,
  referralShareLink,
  referralShareMessage,
  reviewNotice,
  rewardHeadline,
  type ReferralInfo,
} from '@/lib/referralsLogic';

/**
 * Refer & Earn — the same screen the web app has.
 *
 * ## Why this grew back
 *
 * It had been reduced to a code and a Copy button, on the reasoning that reading or
 * sending the code is the only thing a customer opens this screen to do. The product
 * owner has since asked for parity with web, and on looking at the two side by side the
 * argument for parity is the stronger one: web's version explains the offer, and a
 * customer who does not know what they get for sharing a code has no reason to share it.
 * A referral screen that only shows a code assumes the customer already knows the deal.
 *
 * ## Nothing here is duplicated from web
 *
 * Every string and figure comes from `lib/referralsLogic` — `rewardHeadline`,
 * `qualifyingCriteria`, `paidTotalLabel`, `reviewNotice`, `payoutExplainer`,
 * `howItWorksSteps`, `referralShareMessage` — which is the same module web's `Rewards.tsx`
 * and `ReferralCard.tsx` use. So the two screens cannot state different reward amounts or
 * different qualifying rules, and when an admin changes the reward on the server both
 * follow it. That is the whole reason the logic lives there rather than in either UI.
 *
 * The amounts are read from the API rather than hardcoded for the same reason: the page
 * must not promise a figure the server will not pay.
 */
function ReferralsScreen() {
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
  const steps = howItWorksSteps(info.rewardPerSideNgn, info.fundingThresholdNgn);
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
      });
    } catch {
      /*
       * A dismissed share sheet throws on some Android builds. It is not an error the
       * customer needs told about — they closed it deliberately.
       */
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back} accessibilityLabel="Close">
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Rewards</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {isLoading ? (
          <ActivityIndicator style={{ marginTop: 24 }} color={colors.primary} />
        ) : isError ? (
          <View style={styles.errorBlock}>
            <Feather name="wifi-off" size={36} color={colors.mutedForeground} />
            <Text style={[styles.errorText, { color: colors.foreground }]}>Couldn't load your code</Text>
            <TouchableOpacity onPress={() => refetch()} accessibilityRole="button">
              <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : !info.hasCode ? (
          <Text style={[styles.noCode, { color: colors.mutedForeground }]}>No referral code found.</Text>
        ) : (
          <>
            {/* ── Refer & Earn card ─────────────────────────────────────────── */}
            <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={styles.cardHead}>
                <View style={[styles.giftIcon, { backgroundColor: `${colors.primary}18` }]}>
                  <Feather name="gift" size={20} color={colors.primary} />
                </View>
                <View style={styles.flexShrink}>
                  <Text style={[styles.cardTitle, { color: colors.foreground }]}>Refer &amp; Earn</Text>
                  {/*
                    The paused state is stated where the offer is made, not buried lower
                    down. A customer who shares a code during a pause has done the work and
                    will not be paid for it, so this has to be visible before the Share
                    button — and `programmeEnabled` treats an older server as ON, so this
                    never claims a pause that is not real.
                  */}
                  <Text style={[styles.cardSub, { color: colors.mutedForeground }]}>
                    {info.programmeEnabled
                      ? rewardHeadline(info.rewardPerSideNgn)
                      : 'Referral rewards are paused right now'}
                  </Text>
                </View>
              </View>

              <View style={[styles.codeBox, { backgroundColor: colors.background, borderColor: colors.border }]}>
                <Text style={[styles.code, { color: colors.foreground }]} selectable>
                  {info.code}
                </Text>
                <TouchableOpacity
                  onPress={handleCopy}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel={copied ? 'Code copied' : 'Copy referral code'}
                >
                  <Feather name={copied ? 'check' : 'copy'} size={18} color={colors.primary} />
                </TouchableOpacity>
              </View>

              <View style={styles.paidRow}>
                <Feather name="inbox" size={13} color={colors.mutedForeground} />
                <Text style={[styles.paidText, { color: colors.mutedForeground }]}>
                  {paidTotalLabel(info.paidNgn)}
                </Text>
              </View>

              <Button title="Share My Code" onPress={handleShare} />

              <Text style={[styles.criteria, { color: colors.mutedForeground }]}>
                Invite friends · {qualifyingCriteria(info.fundingThresholdNgn)}
              </Text>
            </View>

            {/*
              Awaiting-review reassurance, shown only when there IS something in review.
              `reviewNotice` returns null otherwise, so there is no empty row — a customer
              with no pending rewards should not be told about a queue.
            */}
            {notice && (
              <View style={[styles.noticeBox, { backgroundColor: `${colors.primary}12`, borderColor: `${colors.primary}33` }]}>
                <Feather name="clock" size={14} color={colors.primary} />
                <Text style={[styles.noticeText, { color: colors.foreground }]}>{notice}</Text>
              </View>
            )}

            <Text style={[styles.explainer, { color: colors.mutedForeground }]}>
              {payoutExplainer(info.rewardPerSideNgn, info.fundingThresholdNgn)}
            </Text>

            {/* ── How it works ─────────────────────────────────────────────── */}
            <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Text style={[styles.sectionTitle, { color: colors.foreground }]}>How it works</Text>
              {steps.map((step, i) => (
                <View key={step} style={styles.step}>
                  <View style={[styles.stepNum, { backgroundColor: colors.primary }]}>
                    <Text style={styles.stepNumText}>{i + 1}</Text>
                  </View>
                  <Text style={[styles.stepText, { color: colors.foreground }]}>{step}</Text>
                </View>
              ))}
            </View>
          </>
        )}

        <View style={{ height: Platform.OS === 'web' ? 34 : insets.bottom + 24 }} />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  flexShrink: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingBottom: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 14 },

  card: { borderWidth: 1, borderRadius: 18, padding: 16, gap: 14 },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  giftIcon: { width: 40, height: 40, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  cardTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  cardSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },

  codeBox: {
    borderWidth: 1.5,
    borderRadius: 14,
    paddingVertical: 18,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  // Letter-spaced because the code is read aloud and typed by hand as often as it is
  // copied, and eight unspaced characters are easy to misread.
  code: { fontFamily: 'Outfit_700Bold', fontSize: 24, letterSpacing: 3 },

  paidRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  paidText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  criteria: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, textAlign: 'center', lineHeight: 17 },

  noticeBox: { flexDirection: 'row', gap: 8, borderWidth: 1, borderRadius: 14, padding: 12 },
  noticeText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },

  explainer: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 19, paddingHorizontal: 2 },

  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  step: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  stepNum: { width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  stepNumText: { fontFamily: 'Outfit_700Bold', fontSize: 12, color: '#FFFFFF' },
  stepText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20 },

  noCode: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', marginTop: 24 },
  errorBlock: { alignItems: 'center', gap: 8, marginTop: 24 },
  errorText: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  retry: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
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
export default function ReferralsScreenRoute() {
  return <ReferralsScreen key={useScreenInstance('/referrals')} />;
}
