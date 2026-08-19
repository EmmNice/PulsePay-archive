import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { VaultItem } from '@/components/VaultItem';
import { Avatar } from '@/components/Avatar';
import { initials } from '@/lib/profileLogic';
import { TIER_DISPLAY } from '@/lib/kyc';
import type { Vault } from '@/lib/types';

export default function MoreScreen() {
  const colors = useColors();
  const { user, logout } = useAuth();
  const { topPad, tabBarClearance } = useScreenLayout();

  const vaultQ = useQuery({
    queryKey: ['vaults'],
    queryFn: () => api.get<Vault[]>('/api/vault'),
    retry: 1,
  });

  const vaults = (vaultQ.data ?? []).slice(0, 2);

  interface SettingRow {
    icon: keyof typeof Feather.glyphMap;
    label: string;
    route?: string;
    action?: () => void;
    color?: string;
  }

  /*
   * These are SERVICES-owned rows only (mirrors web's SERVICE_GROUPS): things
   * PulsePay offers, not things about the customer themselves.
   *
   * Identity verification, Personal details, Notifications, Security and
   * Settings/App preferences previously lived in this same list — but those
   * are ME-owned (web's ACCOUNT_GROUPS), reached from the header avatar, not
   * from a services drawer. That merge is exactly the "services drawer AND a
   * second account menu in one place" pattern web's navigation.ts documents
   * removing. They now live in the account hub (app/account.tsx), reached
   * from the profile chip below and from the home header avatar — never from
   * two places at once.
   */
  const settings: SettingRow[] = [
    /*
     * Bills and top-ups lead the list, mirroring web's SERVICE_GROUPS ordering
     * ("Payments and bills" first). These are also the first four Quick Actions
     * on Home — that duplication is deliberate and matches web, which surfaces
     * them both on the dashboard and in the Services hub. What was NOT
     * acceptable was spending a whole bottom-tab slot on them as well, which is
     * why the Bills tab is gone (see the note in (tabs)/_layout.tsx).
     */
    { icon: 'smartphone', label: 'Airtime', route: '/airtime', color: colors.primary },
    { icon: 'wifi', label: 'Data', route: '/data-plans', color: colors.primary },
    { icon: 'zap', label: 'Electricity', route: '/electricity', color: colors.primary },
    { icon: 'tv', label: 'Cable TV', route: '/cable', color: colors.primary },
    { icon: 'list', label: 'Transactions', route: '/transactions', color: colors.primary },
    { icon: 'repeat', label: 'Subscriptions', route: '/subscriptions', color: colors.primary },
    { icon: 'cpu', label: 'Ask Fin (Money AI)', route: '/money-ai', color: colors.primary },
    { icon: 'gift', label: 'Referrals', route: '/referrals', color: colors.primary },
    { icon: 'help-circle', label: 'Help & support', route: '/support', color: colors.primary },
  ];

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
      {/*
        Profile chip — opens the account hub (My account), the same
        destination as tapping the avatar on the Home header. Personal
        details, verification, security and app preferences all live there
        now; this chip is an entry point to it, not a duplicate of it.
      */}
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
              {TIER_DISPLAY[(user?.kycTier ?? 0) as 0 | 1 | 2 | 3]?.label ??
                `Tier ${user?.kycTier ?? 0}`}
            </Text>
          </View>
        </View>
        <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
      </TouchableOpacity>

      {/* Pulse Vault */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Pulse Vault</Text>
          <TouchableOpacity onPress={() => router.push('/vault-create')}>
            <Feather name="plus" size={20} color={colors.primary} />
          </TouchableOpacity>
        </View>

        {vaultQ.isLoading ? (
          <View style={[styles.vaultSkeleton, { backgroundColor: colors.muted, borderRadius: colors.radius }]} />
        ) : vaults.length === 0 ? (
          <TouchableOpacity
            style={[styles.emptyVault, { backgroundColor: colors.muted, borderRadius: colors.radius }]}
            onPress={() => router.push('/vault-create')}
          >
            <Feather name="target" size={22} color={colors.mutedForeground} />
            <Text style={[styles.emptyVaultText, { color: colors.mutedForeground }]}>
              Start saving towards a goal
            </Text>
          </TouchableOpacity>
        ) : (
          <View style={styles.vaultList}>
            {vaults.map((v) => (
              <VaultItem
                key={v.id}
                vault={v}
                onPress={() =>
                  router.push({ pathname: '/vault-detail', params: { id: String(v.id) } })
                }
              />
            ))}
          </View>
        )}
      </View>

      {/* Services rows */}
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
              onPress={s.route ? () => router.push(s.route as any) : s.action}
            >
              <View style={[styles.settingIcon, { backgroundColor: `${s.color}15`, borderRadius: 10 }]}>
                <Feather name={s.icon} size={18} color={s.color} />
              </View>
              <Text style={[styles.settingLabel, { color: colors.foreground }]}>{s.label}</Text>
              <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
            </TouchableOpacity>
          ))}
        </View>
      </View>

      {/* Logout */}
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
  sectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  vaultSkeleton: { height: 80 },
  emptyVault: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16 },
  emptyVaultText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  vaultList: { gap: 10 },
  settingsCard: { borderWidth: StyleSheet.hairlineWidth },
  settingRow: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12 },
  settingIcon: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  settingLabel: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  logoutBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, padding: 14 },
  logoutText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
});
