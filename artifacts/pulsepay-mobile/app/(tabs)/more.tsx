import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useTabBarScroll } from '@/context/TabBarVisibilityContext';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { VaultItem } from '@/components/VaultItem';
import { Avatar } from '@/components/Avatar';
import { initials } from '@/lib/profileLogic';
import { TIER_DISPLAY } from '@/lib/kyc';
import {
  payoutEtaLabel,
  pendingPayoutFor,
  toVaultPayouts,
  toVaults,
  withPendingPayouts,
} from '@/lib/vaultLogic';
import { SERVICE_ROWS } from '@/lib/homeActions';

export default function MoreScreen() {
  const colors = useColors();
  const { user, logout } = useAuth();
  const { topPad, tabBarClearance } = useScreenLayout();
  const tabBarScroll = useTabBarScroll();

  const vaultQ = useQuery({
    queryKey: ['vaults'],
    // Normalised at the boundary — see lib/vaultLogic.ts for why the raw row's
    // `savedAmount`/`targetAmount` cannot be read directly.
    queryFn: async () => toVaults(await api.get<unknown>('/api/vault')),
    retry: 1,
  });

  /*
   * Withdrawals in flight.
   *
   * A vault mid-withdrawal reads ₦0.00 and is `is_broken = true`, which is byte-for-byte what a
   * vault that has already been paid out looks like. Without this the list would show the
   * customer's savings as gone thirty minutes before the money arrives, with no explanation —
   * the same "where is my money" the hold was built to answer.
   */
  const payoutsQ = useQuery({
    queryKey: ['vault-payouts'],
    queryFn: async () => toVaultPayouts(await api.get<unknown>('/api/vault/payouts')),
    retry: 1,
  });

  const payouts = payoutsQ.data ?? [];
  const vaults = withPendingPayouts(vaultQ.data ?? [], payouts).slice(0, 2);

  /*
   * The rows come from `lib/homeActions.ts`, which also owns the Home grid.
   *
   * Both lists live in one module because they are now defined against each other: this
   * tab is "what Home does not already offer". Airtime, Data, Electricity, Cable TV and
   * Subscriptions were all here as well — five of nine rows repeating the Home tiles one
   * tap away — which made Services read as a second dashboard rather than somewhere to
   * find something else.
   *
   * The comment that used to sit here defended that duplication as matching web. Web can
   * afford it: its Services hub is a page you navigate to, not a tab you land on beside
   * the dashboard. Here the two screens are siblings in the same bar.
   *
   * `action` and `color` are gone from the row type: every remaining row is a plain
   * navigation to a route, and Sign out — the only `action` there ever was — is rendered
   * separately below. Colour was `colors.primary` on all nine, which is what the icon
   * would have been anyway.
   */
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
      {...tabBarScroll}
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
                /*
                  The countdown, on the row itself. Tapping through to see why a vault reads zero
                  is one tap too many when the answer is "your money is arriving in 12 minutes".
                */
                footnote={(() => {
                  const p = pendingPayoutFor(payouts, v.id);
                  return p ? `${payoutEtaLabel(p)} — tap to cancel` : undefined;
                })()}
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
              onPress={() => router.push(s.route as any)}
            >
              {/* Brand tint for every row. It already was on all of them; carrying a
                  per-row `color` that never varied only invited one to diverge. */}
              <View style={[styles.settingIcon, { backgroundColor: `${colors.primary}15`, borderRadius: 10 }]}>
                <Feather name={s.icon as keyof typeof Feather.glyphMap} size={18} color={colors.primary} />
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
