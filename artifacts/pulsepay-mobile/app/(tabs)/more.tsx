import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { Avatar } from '@/components/Avatar';
import { initials } from '@/lib/profileLogic';
import { TIER_DISPLAY } from '@/lib/kyc';
import { SERVICE_ROWS } from '@/lib/homeActions';

export default function MoreScreen() {
  const colors = useColors();
  const { user, logout } = useAuth();
  const { topPad, tabBarClearance } = useScreenLayout();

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
              {/*
                Prefer the server's grant-aware label. This badge showed "Premium" to a customer
                whose Ultimate grant was already applied — the limit-upgrade screen and the account
                screen both correctly read "Ultimate" from `effectiveLimits`, and this one alone
                mapped `kycTier` straight to the tier table, which cannot know about a grant. Falls
                back to the local table for an older response that predates `effectiveLimits`.
                Matches app/account.tsx and app/profile.tsx.
              */}
              {user?.effectiveLimits?.label ??
                TIER_DISPLAY[(user?.kycTier ?? 0) as 0 | 1 | 2 | 3]?.label ??
                `Tier ${user?.kycTier ?? 0}`}
            </Text>
          </View>
        </View>
        <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
      </TouchableOpacity>

      {/*
        ── NO INLINE VAULT LIST ────────────────────────────────────────────────
        Pulse Vault is one row in the Services list below, pointing at `/vault`.

        Every vault used to be rendered here as a card. Two things were wrong with that, and
        neither was cosmetic:

          - the section grew as the customer saved, so it was capped at `.slice(0, 2)` to keep
            this screen a sensible height. Withdrawn vaults are never deleted (they cannot be —
            `vault_payouts.vault_id` references them for the audit trail), so those two slots
            filled with dead "₦0.00 · Closed" rows and HID the vaults being actively saved into.
            Truncating a list is the wrong fix for a list that does not belong on the screen.
          - it made Services structurally inconsistent with itself: Airtime is a row you tap,
            while the vault list was a whole feature embedded in a menu.

        The queries that fed it are gone with it. This screen no longer fetches `/api/vault` or
        `/api/vault/payouts` at all, so opening Services costs two fewer requests.
      */}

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
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  settingsCard: { borderWidth: StyleSheet.hairlineWidth },
  settingRow: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12 },
  settingIcon: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  settingLabel: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  logoutBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, padding: 14 },
  logoutText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
});
