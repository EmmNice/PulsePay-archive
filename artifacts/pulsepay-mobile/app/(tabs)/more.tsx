import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { Avatar } from '@/components/Avatar';
import { MenuRow, MenuSectionHeader } from '@/components/MenuList';
import { initials } from '@/lib/profileLogic';
import { accountStanding } from '@/lib/kyc';
import { SERVICE_ROWS } from '@/lib/homeActions';

/**
 * Services tab: a flat profile header, then every service as a full-width row. No cards — the
 * list sits on the screen background with hairline dividers, like a native settings screen.
 */
export default function MoreScreen() {
  const colors = useColors();
  const { user, logout } = useAuth();
  const { topPad, tabBarClearance } = useScreenLayout();
  const standing = accountStanding(user);

  const handleLogout = async () => {
    await logout();
    router.replace('/(auth)/login');
  };

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 16 }]}
      showsVerticalScrollIndicator={false}
    >
      <Text style={[styles.title, { color: colors.foreground }]}>Services</Text>

      <TouchableOpacity
        style={styles.profile}
        onPress={() => router.push('/account')}
        activeOpacity={0.6}
        accessibilityRole="button"
        accessibilityLabel="My account"
        testID="services-profile"
      >
        <Avatar url={user?.profileImageUrl} size={64} fallback={initials(user ?? {})} radius={32} />
        <View style={styles.profileText}>
          <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={1}>
            {user?.firstName} {user?.lastName}
          </Text>
          <Text style={[styles.email, { color: colors.mutedForeground }]} numberOfLines={1}>
            {user?.email}
          </Text>
          <Text style={[styles.standing, { color: colors.accentForeground }]}>{standing.label}</Text>
        </View>
        <Feather name="chevron-right" size={20} color={colors.mutedForeground} />
      </TouchableOpacity>

      <View style={[styles.rule, { backgroundColor: colors.border }]} />

      <MenuSectionHeader title="Services" />
      {SERVICE_ROWS.map((s, i) => (
        <MenuRow
          key={s.label}
          icon={s.icon as keyof typeof Feather.glyphMap}
          label={s.label}
          onPress={() => router.push(s.route as any)}
          last={i === SERVICE_ROWS.length - 1}
          testID={`service-${s.route.replace('/', '')}`}
        />
      ))}

      <MenuSectionHeader title="Account" />
      <MenuRow icon="user" label="My account" onPress={() => router.push('/account')} />
      <MenuRow icon="log-out" label="Sign out" onPress={handleLogout} last tone="destructive" />

      <View style={{ height: tabBarClearance }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20 },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 28, letterSpacing: -0.4, marginBottom: 20 },
  profile: { flexDirection: 'row', alignItems: 'center', gap: 16, paddingBottom: 20 },
  profileText: { flex: 1, gap: 3 },
  name: { fontFamily: 'Outfit_700Bold', fontSize: 19 },
  email: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  standing: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, marginTop: 2 },
  rule: { height: StyleSheet.hairlineWidth },
});
