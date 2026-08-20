import React, { useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  ScrollView,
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
import { referralDisplay, type ReferralInfo } from '@/lib/referralsLogic';

/**
 * Refer & Earn — the code, and a button to copy it.
 *
 * ## Why this is nearly empty now
 *
 * It used to be a marketing page: a gift-icon hero, a "₦500 for you, ₦500 for your
 * friend" headline, a paragraph explaining the qualifying conditions, three stat tiles
 * (paid / awaiting review / not yet qualified), a pill repeating the paid total, a
 * Copy button, a Share button, the full referral link, a review-status notice, a payout
 * explainer, and a numbered "How it works" list. Nine blocks of chrome around one
 * eight-character string.
 *
 * The thing a customer opens this screen to do is read or send their code. Everything
 * else was either information they had not asked for or a second copy of a figure that
 * lives on their transaction list anyway. So the screen is the code and a copy button.
 *
 * The stats and the reward figures still come back on `GET /api/user/referral` — the
 * endpoint is unchanged and the web Rewards page still shows them. Nothing was deleted
 * from the API for this; it simply stopped being rendered here.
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

  const handleCopy = async () => {
    if (!info.code) return;
    await Clipboard.setStringAsync(info.code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back} accessibilityLabel="Close">
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Referral code</Text>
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
            <View style={[styles.codeBox, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Text style={[styles.code, { color: colors.foreground }]} selectable>
                {info.code}
              </Text>
            </View>

            <Button
              title={copied ? 'Copied' : 'Copy code'}
              variant="outline"
              icon={<Feather name={copied ? 'check' : 'copy'} size={16} color={colors.primary} />}
              onPress={handleCopy}
            />
          </>
        )}

        <View style={{ height: Platform.OS === 'web' ? 34 : insets.bottom + 24 }} />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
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
  codeBox: {
    borderWidth: 1.5,
    borderRadius: 14,
    paddingVertical: 22,
    alignItems: 'center',
  },
  // Letter-spaced because the code is read aloud and typed by hand as often as it is
  // copied, and eight unspaced characters are easy to misread.
  code: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: 3 },
  noCode: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', marginTop: 24 },
  errorBlock: { alignItems: 'center', gap: 8, marginTop: 24 },
  errorText: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  retry: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
});
