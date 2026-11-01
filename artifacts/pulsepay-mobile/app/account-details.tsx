import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { Avatar } from '@/components/Avatar';
import { CopyField, InfoRow, MenuRow, MenuSectionHeader } from '@/components/MenuList';
import { formatNaira } from '@/lib/formatMoney';
import { accountStanding } from '@/lib/kyc';
import { fullName, initials } from '@/lib/profileLogic';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { useScreenInstance } from '@/hooks/useScreenInstance';

/**
 * Account Details, opened from the profile card on the More screen: photo, name and tier, the
 * numbers people copy (tag and account number), limits, and personal information.
 */
function AccountDetailsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user } = useAuth();
  const { accountNumber } = useAccountNumber();

  const tier = (user?.kycTier ?? 0) as 0 | 1 | 2 | 3;
  const standing = accountStanding(user);
  const name = fullName(user ?? {});
  const limits = user?.effectiveLimits;

  const details: { label: string; value: string }[] = [
    user?.tag ? { label: 'PulsePay tag', value: `@${user.tag}` } : null,
    user?.phone ? { label: 'Phone number', value: user.phone } : null,
    user?.email ? { label: 'Email address', value: user.email } : null,
    user?.address ? { label: 'Address', value: user.address } : null,
  ].filter((d): d is { label: string; value: string } => d !== null);

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Account Details" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.identity}>
          <TouchableOpacity
            onPress={() => router.push('/profile')}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="Change your photo and personal details"
          >
            <Avatar url={user?.profileImageUrl} size={96} fallback={initials(user ?? {})} radius={48} />
            <View style={[styles.editBadge, { backgroundColor: colors.foreground, borderColor: colors.background }]}>
              <Feather name="edit-2" size={13} color={colors.background} />
            </View>
          </TouchableOpacity>
          <Text style={[styles.identityName, { color: colors.foreground }]} numberOfLines={2}>{name}</Text>
          <View style={styles.standingRow}>
            <Feather name="award" size={15} color={colors.primary} />
            <Text style={[styles.identityStanding, { color: colors.foreground }]}>{standing.label}</Text>
          </View>
          {standing.badge ? (
            <Text style={[styles.identityTier, { color: colors.mutedForeground }]}>{standing.badge}</Text>
          ) : null}
        </View>

        <View style={styles.boxes}>
          {user?.tag ? <CopyField label="Your PulsePay tag" value={`@${user.tag}`} testID="account-copy-tag" /> : null}
          {accountNumber ? (
            <CopyField label="Your Account Number" value={accountNumber} testID="account-copy-number" />
          ) : null}
          {limits ? (
            <View style={[styles.limits, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={styles.limitRow}>
                <View style={styles.limitCol}>
                  <Text style={[styles.limitLabel, { color: colors.mutedForeground }]}>Balance limit</Text>
                  <Text style={[styles.limitValue, { color: colors.foreground }]} numberOfLines={1} adjustsFontSizeToFit>
                    {limits.balanceCap == null ? 'Unlimited' : formatNaira(limits.balanceCap)}
                  </Text>
                </View>
                <View style={styles.limitCol}>
                  <Text style={[styles.limitLabel, { color: colors.mutedForeground }]}>Daily transfer limit</Text>
                  <Text style={[styles.limitValue, { color: colors.foreground }]} numberOfLines={1} adjustsFontSizeToFit>
                    {formatNaira(limits.daily)}
                  </Text>
                </View>
              </View>
              <TouchableOpacity
                onPress={() => router.push(tier < 3 ? '/kyc' : '/limit-upgrade')}
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityLabel={tier < 3 ? 'Upgrade your account' : 'Request a limit upgrade'}
                style={[styles.limitChip, { backgroundColor: colors.accent }]}
              >
                <Text style={[styles.limitChipText, { color: colors.accentForeground }]}>
                  {tier < 3 ? 'Upgrade for higher limits' : 'Request higher limits'}
                </Text>
                <Feather name="chevron-right" size={14} color={colors.accentForeground} />
              </TouchableOpacity>
            </View>
          ) : null}
        </View>

        <MenuSectionHeader title="Personal information" />
        <InfoRow label="Account name" value={name} muted />
        {details.map((d, i) => (
          <InfoRow
            key={d.label}
            label={d.label}
            value={d.value}
            onPress={() => router.push('/profile')}
          />
        ))}
        <MenuRow
          icon="edit-3"
          iconLook="subtle"
          label="Edit personal details"
          description="Name, photo, phone, email and date of birth"
          onPress={() => router.push('/profile')}
          last
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 8 },
  identity: { alignItems: 'center', gap: 6, paddingTop: 4, paddingBottom: 22 },
  editBadge: {
    position: 'absolute',
    right: 0,
    bottom: 2,
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  identityName: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 22, marginTop: 10, textAlign: 'center' },
  standingRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 },
  identityStanding: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  identityTier: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  boxes: { gap: 12 },
  limits: {
    gap: 12,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  limitCol: { flex: 1, gap: 3 },
  limitLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  limitValue: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15.5 },
  limitRow: { flexDirection: 'row', gap: 12 },
  limitChip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    borderRadius: 6,
    paddingVertical: 9,
  },
  limitChipText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 12 },
});

export default function AccountDetailsScreenRoute() {
  return <AccountDetailsScreen key={useScreenInstance('/account-details')} />;
}
