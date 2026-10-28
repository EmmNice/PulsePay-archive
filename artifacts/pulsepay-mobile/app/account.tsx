import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { Avatar } from '@/components/Avatar';
import { MenuGroup, MenuRow } from '@/components/MenuList';
import { accountStanding } from '@/lib/kyc';
import { fullName, initials } from '@/lib/profileLogic';
import { useScreenInstance } from '@/hooks/useScreenInstance';

interface MoreRow {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  description: string;
  route: string;
}

/** Account matters, grouped. Payments and money features live on the Services tab instead. */
const MORE_GROUPS: MoreRow[][] = [
  [
    { icon: 'file-text', label: 'Statements & Reports', description: 'Your history, receipts and account statements.', route: '/transactions' },
    { icon: 'bar-chart-2', label: 'Account Limits', description: 'How much you can send and hold, and how to raise it.', route: '/limit-upgrade' },
    { icon: 'shield', label: 'Identity Verification', description: 'Your tier, BVN and NIN status.', route: '/kyc' },
    { icon: 'briefcase', label: 'Business Verification', description: 'Register your business for higher limits and QR.', route: '/business' },
    { icon: 'edit-3', label: 'Name and Date of Birth', description: 'Correct the details on your account.', route: '/name-change' },
  ],
  [
    { icon: 'lock', label: 'Security', description: 'PIN, password, biometrics and your devices.', route: '/security' },
    { icon: 'bell', label: 'Notifications', description: 'What we tell you about, and how.', route: '/notifications' },
    { icon: 'settings', label: 'App Preferences', description: 'Appearance, language and privacy.', route: '/settings' },
  ],
];

/**
 * More, opened from the profile photo on Home.
 *
 * A profile card that opens Account Details, help on its own card, then the account settings in
 * grouped rows with square icon tiles, and sign out last.
 */
function AccountScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user, logout } = useAuth();
  const standing = accountStanding(user);
  const name = fullName(user ?? {});

  const handleLogout = async () => {
    await logout();
    router.replace('/(auth)/login');
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="More" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        <TouchableOpacity
          style={[styles.profile, { backgroundColor: colors.card, borderColor: colors.border }]}
          onPress={() => router.push('/account-details')}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel={`Account details for ${name}`}
          testID="more-profile"
        >
          <View style={styles.profileTop}>
            <View>
              <Avatar url={user?.profileImageUrl} size={64} fallback={initials(user ?? {})} radius={32} />
              <View style={[styles.tierBadge, { backgroundColor: colors.primary, borderColor: colors.card }]}>
                <Feather name="star" size={10} color="#FFFFFF" />
              </View>
            </View>
            <Feather name="chevron-right" size={20} color={colors.mutedForeground} />
          </View>
          <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={2}>
            {name.toUpperCase()}
          </Text>
          <Text style={[styles.standing, { color: colors.mutedForeground }]} numberOfLines={1}>
            {/* "Pro Tier 2 Account": the name first, then the tier. A granted label has no tier. */}
            {standing.badge ? `${standing.label} ${standing.badge} Account` : `${standing.label} Account`}
          </Text>
        </TouchableOpacity>

        <MenuGroup>
          <MenuRow
            icon="headphones"
            label="Get Help"
            description="Get support or send feedback."
            onPress={() => router.push('/support')}
            last
          />
        </MenuGroup>

        {MORE_GROUPS.map((group, g) => (
          <MenuGroup key={g}>
            {group.map((row, i) => (
              <MenuRow
                key={row.route}
                icon={row.icon}
                label={row.label}
                description={row.description}
                onPress={() => router.push(row.route as any)}
                last={i === group.length - 1}
              />
            ))}
          </MenuGroup>
        ))}

        <MenuGroup>
          <MenuRow icon="log-out" label="Sign out" onPress={handleLogout} last tone="destructive" />
        </MenuGroup>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 8, gap: 14 },
  profile: { borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, padding: 18, gap: 4 },
  profileTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12 },
  tierBadge: {
    position: 'absolute',
    right: -4,
    bottom: -2,
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  name: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 24, letterSpacing: 0, lineHeight: 29 },
  standing: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
});

export default function AccountScreenRoute() {
  return <AccountScreen key={useScreenInstance('/account')} />;
}
