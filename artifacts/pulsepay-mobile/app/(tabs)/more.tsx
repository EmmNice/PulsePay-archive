import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { Avatar } from '@/components/Avatar';
import { MenuGroup, MenuRow } from '@/components/MenuList';
import { fullName, initials } from '@/lib/profileLogic';
import { accountStanding } from '@/lib/kyc';
import { SERVICE_ROWS } from '@/lib/homeActions';

/**
 * Services tab.
 *
 * A profile card that opens Account details, help on its own card where it is easy to find, then
 * every service as a row on one grouped card, and sign out last. Each row carries a square icon
 * tile and one line saying what it is for.
 */
export default function MoreScreen() {
  const colors = useColors();
  const { user, logout } = useAuth();
  const { topPad, tabBarClearance } = useScreenLayout();
  const standing = accountStanding(user);
  const help = SERVICE_ROWS.find((s) => s.route === '/support');
  const services = SERVICE_ROWS.filter((s) => s !== help);

  const handleLogout = async () => {
    await logout();
    router.replace('/(auth)/login');
  };

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 12 }]}
      showsVerticalScrollIndicator={false}
    >
      <Text style={[styles.title, { color: colors.foreground }]}>Services</Text>

      <TouchableOpacity
        style={[styles.profile, { backgroundColor: colors.card, borderColor: colors.border }]}
        onPress={() => router.push('/account')}
        activeOpacity={0.7}
        accessibilityRole="button"
        accessibilityLabel={`Account details for ${fullName(user ?? {})}`}
        testID="services-profile"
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
          {fullName(user ?? {}).toUpperCase()}
        </Text>
        <Text style={[styles.standing, { color: colors.mutedForeground }]} numberOfLines={1}>
          {standing.label}
          {user?.email ? ` · ${user.email}` : ''}
        </Text>
      </TouchableOpacity>

      {help ? (
        <MenuGroup>
          <MenuRow
            icon={help.icon as keyof typeof Feather.glyphMap}
            label="Get Help"
            description={help.description}
            onPress={() => router.push(help.route as any)}
            last
            testID="service-support"
          />
        </MenuGroup>
      ) : null}

      <MenuGroup>
        {services.map((s, i) => (
          <MenuRow
            key={s.label}
            icon={s.icon as keyof typeof Feather.glyphMap}
            label={s.label}
            description={s.description}
            onPress={() => router.push(s.route as any)}
            last={i === services.length - 1}
            testID={`service-${s.route.replace('/', '')}`}
          />
        ))}
      </MenuGroup>

      <MenuGroup>
        <MenuRow icon="log-out" label="Sign out" onPress={handleLogout} last tone="destructive" />
      </MenuGroup>

      <View style={{ height: tabBarClearance }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 16, gap: 14 },
  title: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 17,
    textAlign: 'center',
    marginBottom: 10,
  },
  profile: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 4,
  },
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
  name: { fontFamily: 'Outfit_700Bold', fontSize: 24, letterSpacing: -0.2, lineHeight: 29 },
  standing: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
});
