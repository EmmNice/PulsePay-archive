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
} from '@workspace/money-rules';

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
            {}
            <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={styles.cardHead}>
                <View style={[styles.giftIcon, { backgroundColor: `${colors.primary}18` }]}>
                  <Feather name="gift" size={20} color={colors.primary} />
                </View>
                <View style={styles.flexShrink}>
                  <Text style={[styles.cardTitle, { color: colors.foreground }]}>Refer &amp; Earn</Text>
                  {}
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

            {}
            {notice && (
              <View style={[styles.noticeBox, { backgroundColor: `${colors.primary}12`, borderColor: `${colors.primary}33` }]}>
                <Feather name="clock" size={14} color={colors.primary} />
                <Text style={[styles.noticeText, { color: colors.foreground }]}>{notice}</Text>
              </View>
            )}

            <Text style={[styles.explainer, { color: colors.mutedForeground }]}>
              {payoutExplainer(info.rewardPerSideNgn, info.fundingThresholdNgn)}
            </Text>

            {}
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
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 14 },

  card: { borderWidth: 1, borderRadius: 18, padding: 16, gap: 14 },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  giftIcon: { width: 40, height: 40, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  cardTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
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
  code: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 24, letterSpacing: 3 },

  paidRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  paidText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  criteria: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, textAlign: 'center', lineHeight: 17 },

  noticeBox: { flexDirection: 'row', gap: 8, borderWidth: 1, borderRadius: 14, padding: 12 },
  noticeText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },

  explainer: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 19, paddingHorizontal: 2 },

  sectionTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  step: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  stepNum: { width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  stepNumText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 12, color: '#FFFFFF' },
  stepText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20 },

  noCode: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', marginTop: 24 },
  errorBlock: { alignItems: 'center', gap: 8, marginTop: 24 },
  errorText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  retry: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
});

export default function ReferralsScreenRoute() {
  return <ReferralsScreen key={useScreenInstance('/referrals')} />;
}
