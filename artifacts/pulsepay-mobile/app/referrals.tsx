import React, { useState } from 'react';
import { Platform, ScrollView, Share, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/Button';

export default function ReferralsScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const [copied, setCopied] = useState(false);

  const code = user?.referralCode ?? '';
  const link = `https://pulsepay.com.ng/signup?ref=${code}`;

  const handleCopy = async () => {
    try {
      const Clipboard = await import('expo-clipboard');
      await Clipboard.setStringAsync(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  const handleShare = async () => {
    try {
      await Share.share({
        message: `Join me on PulsePay — Nigeria's modern digital wallet! Sign up with my referral code ${code}: ${link}`,
        title: 'Join PulsePay',
      });
    } catch {}
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Refer & Earn</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={[styles.content, { paddingTop: 32 }]} showsVerticalScrollIndicator={false}>
        {/* Hero */}
        <View style={styles.hero}>
          <View style={[styles.heroIcon, { backgroundColor: `${colors.primary}18` }]}>
            <Feather name="gift" size={48} color={colors.primary} />
          </View>
          <Text style={[styles.heroTitle, { color: colors.foreground }]}>Invite friends, earn rewards</Text>
          <Text style={[styles.heroSub, { color: colors.mutedForeground }]}>
            Share your referral code with friends. When they sign up and transact, you both earn.
          </Text>
        </View>

        {/* Code */}
        {code ? (
          <>
            <View style={[styles.codeBox, { backgroundColor: `${colors.primary}10`, borderColor: colors.primary, borderRadius: colors.radius }]}>
              <Text style={[styles.codeLabel, { color: colors.mutedForeground }]}>Your referral code</Text>
              <Text style={[styles.code, { color: colors.primary }]}>{code}</Text>
            </View>

            <View style={styles.btns}>
              <Button
                title={copied ? 'Copied!' : 'Copy Code'}
                variant="outline"
                style={styles.halfBtn}
                icon={<Feather name={copied ? 'check' : 'copy'} size={16} color={colors.primary} />}
                onPress={handleCopy}
              />
              <Button
                title="Share"
                style={styles.halfBtn}
                icon={<Feather name="share-2" size={16} color="#fff" />}
                onPress={handleShare}
              />
            </View>

            {/* Referral link */}
            <View style={[styles.linkBox, { backgroundColor: colors.muted, borderRadius: colors.radius }]}>
              <Text style={[styles.linkLabel, { color: colors.mutedForeground }]}>Referral link</Text>
              <Text style={[styles.link, { color: colors.primary }]} numberOfLines={1}>{link}</Text>
            </View>
          </>
        ) : (
          <Text style={[styles.noCode, { color: colors.mutedForeground }]}>No referral code found.</Text>
        )}

        {/* How it works */}
        <View style={styles.howSection}>
          <Text style={[styles.howTitle, { color: colors.foreground }]}>How it works</Text>
          {[
            { n: '1', text: 'Share your code with friends' },
            { n: '2', text: 'They sign up using your code' },
            { n: '3', text: 'Rewards are credited automatically' },
          ].map((s) => (
            <View key={s.n} style={styles.step}>
              <View style={[styles.stepNum, { backgroundColor: colors.primary }]}>
                <Text style={styles.stepNumText}>{s.n}</Text>
              </View>
              <Text style={[styles.stepText, { color: colors.foreground }]}>{s.text}</Text>
            </View>
          ))}
        </View>

        <View style={{ height: Platform.OS === 'web' ? 34 : insets.bottom + 40 }} />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { paddingHorizontal: 24, gap: 24 },
  hero: { alignItems: 'center', gap: 12 },
  heroIcon: { width: 100, height: 100, borderRadius: 30, alignItems: 'center', justifyContent: 'center' },
  heroTitle: { fontFamily: 'Outfit_700Bold', fontSize: 22, letterSpacing: -0.5, textAlign: 'center' },
  heroSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  codeBox: { alignItems: 'center', padding: 20, borderWidth: 1.5, gap: 6 },
  codeLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  code: { fontFamily: 'Outfit_700Bold', fontSize: 28, letterSpacing: 4 },
  btns: { flexDirection: 'row', gap: 12 },
  halfBtn: { flex: 1 },
  linkBox: { padding: 12, gap: 4 },
  linkLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  link: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  noCode: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center' },
  howSection: { gap: 12 },
  howTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  step: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  stepNum: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  stepNumText: { fontFamily: 'Outfit_700Bold', fontSize: 15, color: '#fff' },
  stepText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, flex: 1 },
});
