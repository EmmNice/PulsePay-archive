import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { Avatar } from '@/components/Avatar';
import { initials } from '@/lib/profileLogic';
import { TIER_DISPLAY, accountStanding } from '@/lib/kyc';
import { SERVICE_ROWS } from '@/lib/homeActions';

export default function MoreScreen() {
  const colors = useColors();
  const { user, logout } = useAuth();
  const { topPad, tabBarClearance } = useScreenLayout();

  const settings = SERVICE_ROWS;

  const handleLogout = async () => {
    await logout();
    router.replace('/(auth)/login');
  };

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 20 }]}
      showsVerticalScrollIndicator={false}
    >
      {}
      <TouchableOpacity
        style={[styles.profileCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}
        onPress={() => router.push('/account')}
        activeOpacity={0.8}
        accessibilityRole="button"
        accessibilityLabel="My account"
      >
        <Avatar url={user?.profileImageUrl} size={52} fallback={initials(user ?? {})} radius={26} />
        <View style={styles.profileInfo}>
          <Text style={[styles.profileName, { color: colors.foreground }]}>
            {user?.firstName} {user?.lastName}
          </Text>
          <Text style={[styles.profileEmail, { color: colors.mutedForeground }]}>
            {user?.email}
          </Text>
          <View style={[styles.tierBadge, { backgroundColor: `${colors.primary}18` }]}>
            <Text style={[styles.tierText, { color: colors.primary }]}>
              {}
              {accountStanding(user).label}
            </Text>
          </View>
        </View>
        <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
      </TouchableOpacity>

      {}

      {}
      <View style={styles.section}>
        <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Services</Text>
        <View style={[styles.settingsCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
          {settings.map((s, i) => (
            <TouchableOpacity
              key={s.label}
              style={[
                styles.settingRow,
                i < settings.length - 1 && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
              ]}
              onPress={() => router.push(s.route as any)}
            >
              {}
              <View style={[styles.settingIcon, { backgroundColor: `${colors.primary}15`, borderRadius: 10 }]}>
                <Feather name={s.icon as keyof typeof Feather.glyphMap} size={18} color={colors.primary} />
              </View>
              <Text style={[styles.settingLabel, { color: colors.foreground }]}>{s.label}</Text>
              <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
            </TouchableOpacity>
          ))}
        </View>
      </View>

      {}
      <TouchableOpacity
        style={[styles.logoutBtn, { backgroundColor: `${colors.destructive}12`, borderRadius: colors.radius }]}
        onPress={handleLogout}
      >
        <Feather name="log-out" size={18} color={colors.destructive} />
        <Text style={[styles.logoutText, { color: colors.destructive }]}>Sign out</Text>
      </TouchableOpacity>

      <View style={{ height: tabBarClearance }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 20 },
  profileCard: { flexDirection: 'row', alignItems: 'center', padding: 16, borderWidth: StyleSheet.hairlineWidth, gap: 14 },
  avatar: { width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontFamily: 'Outfit_700Bold', fontSize: 18 },
  profileInfo: { flex: 1, gap: 3 },
  profileName: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  profileEmail: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  tierBadge: { alignSelf: 'flex-start', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 20, marginTop: 4 },
  tierText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11 },
  section: { gap: 12 },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  settingsCard: { borderWidth: StyleSheet.hairlineWidth },
  settingRow: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12 },
  settingIcon: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  settingLabel: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  logoutBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, padding: 14 },
  logoutText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
});
