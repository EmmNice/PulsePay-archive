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

/**
 * The account hub — reached from the header avatar, mirroring web's `/account`
 * (see artifacts/pulsepay-web/src/lib/navigation.ts: "My account (header
 * avatar) — ME. Identity, verification, security, preferences. Never a
 * bottom tab, because it is not a place you 'go', it is who you are.").
 *
 * Mobile never had this screen. Tapping the profile chip on the More tab went
 * straight to Personal details, and Settings/Security/Notifications were all
 * flattened into a single "Account" list on the More tab alongside unrelated
 * Services-owned rows (Transactions, Subscriptions, Referrals, Help &
 * support) — exactly the "services drawer AND a second account menu in one
 * place" pattern web's navigation.ts explicitly documents removing. This
 * screen is the ME destination web already has; the More tab's remaining
 * rows are the PULSEPAY (services) destination and are left as-is there.
 *
 * Groups mirror ACCOUNT_GROUPS exactly: Personal information, Verification,
 * Security, Preferences (Notifications + App preferences/Settings).
 */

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
    /*
     * Two verifications, deliberately separate rows.
     *
     * Identity verification raises what one PERSON can move. Business verification
     * verifies a COMPANY — CAC number, TIN, directors, certificates — and is what
     * unlocks business limits and QR acceptance. Folding the second into the first
     * would mean asking someone for a CAC certificate on the way to raising their
     * personal transfer limit.
     */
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
  /*
   * Grant-aware, and it drops the tier number for Ultimate: that standing sits on top of Tier 3, so
   * "Tier 3 · Ultimate" would name a ceiling the customer is actually above. See accountStanding.
   */
  const standing = accountStanding(user);
  const name = fullName(user ?? {});

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="My account" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {/* Identity card */}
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
              {/* From `virtual_accounts`, not the user record — `users` has no
                  account_number column, so this was always blank. */}
              <Text style={[styles.identityAcct, { color: colors.mutedForeground }]}>{accountNumber ?? ''}</Text>
            </View>
          </View>
        </TouchableOpacity>

        {/*
          The label has to follow the tier.
          
          It read "Verify your identity" for everyone below Tier 3, so a customer who
          had already completed BVN and NIN verification — and whose badge on this very
          screen said "Tier 2 · Premium Wallet" — was still being told to verify an
          identity that was already verified. At Tier 2 the remaining action is not
          verification, it is raising the ceiling.
        */}
        {tier < 3 && (
          <Button
            title={tier >= 2 ? 'Upgrade to Tier 3' : 'Verify your identity'}
            variant="outline"
            size="sm"
            onPress={() => router.push('/kyc')}
          />
        )}

        {/* Grouped nav list */}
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

/*
 * ── FRESH ON RE-ENTRY ────────────────────────────────────────────────────────
 *
 * The screen above is unchanged; it is simply no longer the default export. The wrapper keys it on
 * `useScreenInstance`, so leaving the route discards the instance and coming back mounts a new one
 * with no leftover error, no half-filled form, no open sheet and no stale spinner.
 *
 * A remount rather than a reset function, because a reset function is a hand-maintained list of
 * fields and the day somebody adds one and forgets the list is the day the bug returns. See the
 * hook's docblock for why the trigger is route departure and not blur.
 */
export default function AccountScreenRoute() {
  return <AccountScreen key={useScreenInstance('/account')} />;
}
