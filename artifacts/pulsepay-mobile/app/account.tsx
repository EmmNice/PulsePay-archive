import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { Avatar } from '@/components/Avatar';
import { MenuRow, MenuSectionHeader } from '@/components/MenuList';
import { accountStanding } from '@/lib/kyc';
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

  // What each section shows on the right, so the screen answers "where do I stand" at a glance.
  const valueFor = (route: string): string | undefined => {
    if (route === '/kyc') return standing.headline;
    return undefined;
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="My account" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        <TouchableOpacity
          style={styles.identity}
          onPress={() => router.push('/profile')}
          activeOpacity={0.6}
          accessibilityRole="button"
          accessibilityLabel="Personal details"
        >
          <Avatar url={user?.profileImageUrl} size={72} fallback={initials(user ?? {})} radius={36} />
          <Text style={[styles.identityName, { color: colors.foreground }]} numberOfLines={1}>{name}</Text>
          <Text style={[styles.identityEmail, { color: colors.mutedForeground }]} numberOfLines={1}>{user?.email}</Text>
          {accountNumber ? (
            <Text style={[styles.identityAcct, { color: colors.mutedForeground }]}>Account {accountNumber}</Text>
          ) : null}
          <Text style={[styles.identityStanding, { color: colors.accentForeground }]}>{standing.headline}</Text>
        </TouchableOpacity>

        {tier < 3 && (
          <TouchableOpacity
            style={[styles.prompt, { borderColor: colors.border }]}
            onPress={() => router.push('/kyc')}
            activeOpacity={0.6}
            accessibilityRole="button"
          >
            <Feather name="arrow-up-circle" size={20} color={colors.primary} />
            <Text style={[styles.promptText, { color: colors.foreground }]}>
              {tier >= 2 ? 'Upgrade to Tier 3 for higher limits' : 'Verify your identity to unlock your account'}
            </Text>
            <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
          </TouchableOpacity>
        )}

        {ACCOUNT_GROUPS.map((group) => (
          <View key={group.title}>
            <MenuSectionHeader title={group.title} />
            {group.items.map((item, i) => (
              <MenuRow
                key={item.route}
                icon={item.icon}
                label={item.label}
                description={item.description}
                value={valueFor(item.route)}
                onPress={() => router.push(item.route as any)}
                last={i === group.items.length - 1}
              />
            ))}
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 8 },
  identity: { alignItems: 'center', gap: 4, paddingTop: 8, paddingBottom: 24 },
  identityName: { fontFamily: 'Outfit_700Bold', fontSize: 21, marginTop: 10 },
  identityEmail: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  identityAcct: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  identityStanding: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, marginTop: 4 },
  prompt: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  promptText: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});

export default function AccountScreenRoute() {
  return <AccountScreen key={useScreenInstance('/account')} />;
}
