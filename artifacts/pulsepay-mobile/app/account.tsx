import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { Avatar } from '@/components/Avatar';
import { Button } from '@/components/Button';
import { TIER_DISPLAY, accountStanding } from '@/lib/kyc';
import { fullName, initials } from '@/lib/profileLogic';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { useScreenInstance } from '@/hooks/useScreenInstance';

interface AccountRow {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  description: string;
  route: string;
}

interface AccountGroup {
  title: string;
  items: AccountRow[];
}

const ACCOUNT_GROUPS: AccountGroup[] = [
  {
    title: 'Personal information',
    items: [
      { icon: 'user', label: 'Personal details', description: 'Name, photo, phone, email and date of birth', route: '/profile' },
    ],
  },
  {
    title: 'Verification',
    items: [
      { icon: 'shield', label: 'Identity verification', description: 'Your tier, BVN and NIN status', route: '/kyc' },
      { icon: 'briefcase', label: 'Business verification', description: 'Register your business for higher limits and QR', route: '/business' },
    ],
  },
  {
    title: 'Security',
    items: [
      { icon: 'lock', label: 'Security centre', description: 'Transaction PIN, password, devices and sessions', route: '/security' },
    ],
  },
  {
    title: 'Preferences',
    items: [
      { icon: 'bell', label: 'Notifications', description: 'What we tell you about, and how', route: '/notifications' },
      { icon: 'settings', label: 'App preferences', description: 'Appearance, language and privacy', route: '/settings' },
    ],
  },
];

function AccountScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user } = useAuth();
  const { accountNumber } = useAccountNumber();

  const tier = (user?.kycTier ?? 0) as 0 | 1 | 2 | 3;
  const standing = accountStanding(user);
  const name = fullName(user ?? {});

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="My account" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {}
        <TouchableOpacity
          style={[styles.identityCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}
          onPress={() => router.push('/profile')}
          activeOpacity={0.8}
        >
          <Avatar url={user?.profileImageUrl} size={56} fallback={initials(user ?? {})} radius={16} />
          <View style={{ flex: 1 }}>
            <Text style={[styles.identityName, { color: colors.foreground }]} numberOfLines={1}>{name}</Text>
            <Text style={[styles.identityEmail, { color: colors.mutedForeground }]} numberOfLines={1}>{user?.email}</Text>
            <View style={styles.identityBottom}>
              <View style={[styles.tierChip, { backgroundColor: `${colors.primary}18` }]}>
                <Text style={[styles.tierText, { color: colors.primary }]}>{standing.headline}</Text>
              </View>
              {}
              <Text style={[styles.identityAcct, { color: colors.mutedForeground }]}>{accountNumber ?? ''}</Text>
            </View>
          </View>
        </TouchableOpacity>

        {}
        {tier < 3 && (
          <Button
            title={tier >= 2 ? 'Upgrade to Tier 3' : 'Verify your identity'}
            variant="outline"
            size="sm"
            onPress={() => router.push('/kyc')}
          />
        )}

        {}
        {ACCOUNT_GROUPS.map((group) => (
          <View key={group.title} style={styles.group}>
            <Text style={[styles.groupTitle, { color: colors.mutedForeground }]}>{group.title.toUpperCase()}</Text>
            <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              {group.items.map((item, i) => (
                <TouchableOpacity
                  key={item.route}
                  style={[
                    styles.row,
                    i < group.items.length - 1 && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
                  ]}
                  onPress={() => router.push(item.route as any)}
                >
                  <View style={[styles.rowIcon, { backgroundColor: `${colors.primary}15` }]}>
                    <Feather name={item.icon} size={17} color={colors.primary} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.rowLabel, { color: colors.foreground }]}>{item.label}</Text>
                    <Text style={[styles.rowDesc, { color: colors.mutedForeground }]} numberOfLines={1}>{item.description}</Text>
                  </View>
                  <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
                </TouchableOpacity>
              ))}
            </View>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 4, gap: 16 },
  identityCard: { flexDirection: 'row', alignItems: 'center', gap: 14, padding: 16, borderWidth: StyleSheet.hairlineWidth },
  identityAvatar: { width: 56, height: 56, borderRadius: 16, overflow: 'hidden' },
  avatarFallback: { width: 56, height: 56, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  avatarInitials: { fontFamily: 'Outfit_700Bold', fontSize: 18 },
  identityName: { fontFamily: 'Outfit_700Bold', fontSize: 16 },
  identityEmail: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 1 },
  identityBottom: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
  tierChip: { paddingHorizontal: 9, paddingVertical: 3, borderRadius: 20 },
  tierText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11 },
  identityAcct: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  group: { gap: 8 },
  groupTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11, letterSpacing: 0.8 },
  card: { borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  rowIcon: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  rowLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  rowDesc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 1 },
});

export default function AccountScreenRoute() {
  return <AccountScreen key={useScreenInstance('/account')} />;
}
