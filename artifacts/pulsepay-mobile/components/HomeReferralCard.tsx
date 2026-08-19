import React, { useState } from 'react';
import { Share, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { api } from '@/lib/api';
import {
  formatNgn,
  referralDisplay,
  referralShareLink,
  referralShareMessage,
  rewardHeadline,
  type ReferralInfo,
} from '@/lib/referralsLogic';

/**
 * Compact Refer & Earn card for the home screen.
 *
 * The referral code was reachable on mobile only by going Services → Referrals,
 * so a customer never saw it on the screen they actually open — which is what
 * was reported as "referral code not showing". Web surfaces the same thing via
 * its `ReferralCard` component; this is the condensed home-screen form of it:
 * the code, one tap to copy, one tap to share, and a route into the full
 * Refer & Earn screen for the stats and the payout explainer.
 *
 * Every figure comes from `GET /api/user/referral` through the shared
 * `referralsLogic` helpers, so this cannot promise a different reward from the
 * full screen or from web.
 */
export function HomeReferralCard() {
  const colors = useColors();
  const [copied, setCopied] = useState(false);

  const { data } = useQuery({
    queryKey: ['referral'],
    queryFn: () => api.get<ReferralInfo>('/api/user/referral'),
    staleTime: 60_000,
    retry: false,
  });

  const info = referralDisplay(data);
  // Nothing to show until the server has actually issued a code — an empty
  // code box would read as a broken feature.
  if (!info.hasCode) return null;

  const link = referralShareLink(data, info.code);

  const handleCopy = async () => {
    await Clipboard.setStringAsync(info.code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleShare = async () => {
    try {
      await Share.share({
        message: referralShareMessage(info.code, link, info.rewardPerSideNgn),
        title: 'Join PulsePay',
      });
    } catch {
      // Sheet dismissed — not an error.
    }
  };

  return (
    <View style={[styles.card, { backgroundColor: `${colors.primary}0F`, borderColor: `${colors.primary}33`, borderRadius: 18 }]}>
      <TouchableOpacity style={styles.head} onPress={() => router.push('/referrals')} activeOpacity={0.7}>
        <View style={[styles.icon, { backgroundColor: `${colors.primary}22` }]}>
          <Feather name="gift" size={16} color={colors.primary} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={[styles.title, { color: colors.foreground }]}>Refer &amp; Earn</Text>
          <Text style={[styles.sub, { color: colors.mutedForeground }]} numberOfLines={1}>
            {rewardHeadline(info.rewardPerSideNgn)}
          </Text>
        </View>
        {info.paidNgn > 0 && (
          <View style={[styles.earned, { backgroundColor: `${colors.success}1E` }]}>
            <Text style={[styles.earnedText, { color: colors.success }]}>{formatNgn(info.paidNgn)}</Text>
          </View>
        )}
        <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
      </TouchableOpacity>

      <View style={[styles.codeRow, { backgroundColor: colors.background, borderColor: colors.border }]}>
        <Text style={[styles.code, { color: colors.foreground }]} numberOfLines={1}>{info.code}</Text>
        <TouchableOpacity
          onPress={handleCopy}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel="Copy referral code"
        >
          <Feather name={copied ? 'check' : 'copy'} size={16} color={copied ? colors.success : colors.mutedForeground} />
        </TouchableOpacity>
        <TouchableOpacity
          onPress={handleShare}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel="Share referral code"
        >
          <Feather name="share-2" size={16} color={colors.primary} />
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: StyleSheet.hairlineWidth, padding: 14, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  icon: { width: 32, height: 32, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14 },
  sub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: 1 },
  earned: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 12 },
  earnedText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 11 },
  codeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  code: { flex: 1, fontFamily: 'Outfit_700Bold', fontSize: 17, letterSpacing: 3 },
});
