import React, { useEffect, useState } from 'react';
import {
  Alert,
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { useThemePreference, type ThemePreference } from '@/context/ThemeContext';
import { Avatar } from '@/components/Avatar';
import { initials } from '@/lib/profileLogic';
import {
  LOCK_MODES,
  LOCK_MODE_LABELS,
  readLockMode,
  writeLockMode,
  type LockMode,
} from '@/lib/appLock';
import { enablePush, getPushState } from '@/lib/notifications';
import { describePushState, type PushState } from '@/lib/notificationsLogic';

const APPEARANCE_OPTIONS: { value: ThemePreference; label: string; icon: keyof typeof Feather.glyphMap }[] = [
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
  { value: 'system', label: 'System', icon: 'smartphone' },
];

export default function SettingsScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { user, logout, biometricEnabled, enableBiometric, disableBiometric } = useAuth();
  const { preference, setPreference } = useThemePreference();
  const [biometricToggling, setBiometricToggling] = useState(false);
  const [push, setPush] = useState<PushState | null>(null);
  const [pushToggling, setPushToggling] = useState(false);
  const [lockMode, setLockMode] = useState<LockMode>('immediately');

  useEffect(() => {
    let cancelled = false;
    void readLockMode().then((mode) => {
      if (!cancelled) setLockMode(mode);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLockModeChange = async (mode: LockMode) => {
    setLockMode(mode);
    await writeLockMode(mode);
  };

  // Read the live OS permission rather than a stored preference. A preference goes
  // stale the moment notifications are turned off in system settings, and the stale
  // value is the one that reads "On".
  useEffect(() => {
    let cancelled = false;
    void getPushState().then((state) => {
      if (!cancelled) setPush(state);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * The switch reflects the OS, and the OS is the only thing that can revoke it.
   *
   * There is no API to withdraw notification permission from inside the app, so a
   * toggle that simply flipped itself off would be describing a state that had not
   * changed — the same overstatement the biometric comment above is about, pointed
   * the other way. Turning it off therefore offers system settings, which is where
   * it can actually be done, and the row keeps showing what the OS reports.
   */
  const handlePushToggle = async (value: boolean) => {
    setPushToggling(true);
    try {
      if (!value) {
        Alert.alert(
          'Turn off notifications',
          'Notifications are controlled by your device settings. Open settings to turn them off for PulsePay.',
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Open settings', onPress: () => void Linking.openSettings() },
          ],
        );
        return;
      }

      const next = await enablePush();
      setPush(next);

      if (next.enabled) return;

      if (next.reason === 'blocked') {
        Alert.alert(
          'Notifications are blocked',
          'PulsePay cannot ask again. Allow notifications for PulsePay in your device settings to be told about transactions.',
          [
            { text: 'Not now', style: 'cancel' },
            { text: 'Open settings', onPress: () => void Linking.openSettings() },
          ],
        );
      } else if (next.reason === 'no_token') {
        // Permission granted and still unreachable. Says so rather than showing On.
        Alert.alert(
          'Could not register this device',
          'You allowed notifications, but this device could not be registered for delivery. This is expected on a simulator.',
        );
      }
    } finally {
      setPushToggling(false);
    }
  };

  /**
   * Turning biometrics on can legitimately fail — no sensor, or nothing enrolled.
   * `enableBiometric` reports that instead of storing the preference, and the toggle
   * has to say so. Showing "On" for something the device cannot do is how the web
   * app's inert biometric toggle came to overstate the customer's protection.
   */
  const handleBiometricToggle = async (value: boolean) => {
    setBiometricToggling(true);
    try {
      if (!value) {
        await disableBiometric();
        return;
      }
      const availability = await enableBiometric();
      if (!availability.available) {
        Alert.alert(
          'Biometrics unavailable',
          availability.reason === 'not_enrolled'
            ? 'Set up Face ID or a fingerprint in your device settings first, then turn this on.'
            : availability.reason === 'no_hardware'
              ? 'This device does not have a biometric sensor. Your password will be used to unlock PulsePay.'
              : 'We could not enable biometrics on this device. Your password will be used to unlock PulsePay.',
        );
      }
    } finally {
      setBiometricToggling(false);
    }
  };

  const handleLogout = () => {
    Alert.alert('Sign out', 'Are you sure you want to sign out?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign out',
        style: 'destructive',
        onPress: async () => {
          await logout();
          router.replace('/(auth)/login');
        },
      },
    ]);
  };

  const handleSetPin = () => {
    router.push('/(auth)/pin-setup');
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Settings</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {/*
          Appearance — Light / Dark / System.
          Mirrors web's identical 3-way segmented control on its own "App
          preferences" page (Settings.tsx). This did not exist on mobile at
          all before — there was no way to force Light or Dark independent of
          the phone's own setting, and "System" wasn't a real choice because
          it was the only possible behaviour.
        */}
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>APPEARANCE</Text>
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
            <View style={styles.appearanceRow}>
              <View
                style={styles.segmented}
                accessibilityRole="radiogroup"
                accessibilityLabel="Appearance"
              >
                {APPEARANCE_OPTIONS.map((opt) => {
                  const active = preference === opt.value;
                  return (
                    <TouchableOpacity
                      key={opt.value}
                      onPress={() => setPreference(opt.value)}
                      style={[
                        styles.segment,
                        {
                          backgroundColor: active ? colors.background : 'transparent',
                          borderRadius: colors.radius - 4,
                        },
                      ]}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: active }}
                      accessibilityLabel={opt.label}
                    >
                      <Feather
                        name={opt.icon}
                        size={14}
                        color={active ? colors.foreground : colors.mutedForeground}
                      />
                      <Text
                        style={[
                          styles.segmentLabel,
                          { color: active ? colors.foreground : colors.mutedForeground },
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>
          </View>
        </View>

        {/* Profile */}
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>PROFILE</Text>
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
            <View style={styles.profileRow}>
              {/*
                The real profile picture. This previously rendered initials and
                nothing else — there was no image branch at all — so a customer
                who had set a photo still saw their initials here forever.
              */}
              <Avatar url={user?.profileImageUrl} size={52} fallback={initials(user ?? {})} radius={26} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.name, { color: colors.foreground }]}>{user?.firstName} {user?.lastName}</Text>
                <Text style={[styles.email, { color: colors.mutedForeground }]}>{user?.email}</Text>
                <Text style={[styles.acct, { color: colors.mutedForeground }]}>Acc: {user?.accountNumber}</Text>
              </View>
            </View>
          </View>
        </View>

        {/* Security */}
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>SECURITY</Text>
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
            {/* Biometrics - only on native */}
            {Platform.OS !== 'web' && (
              <View style={[styles.row, { borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth }]}>
                <View style={[styles.rowIcon, { backgroundColor: `${colors.primary}18` }]}>
                  <Feather name="lock" size={18} color={colors.primary} />
                </View>
                <Text style={[styles.rowLabel, { color: colors.foreground }]}>Biometric unlock</Text>
                <Switch
                  value={biometricEnabled}
                  onValueChange={handleBiometricToggle}
                  trackColor={{ false: colors.border, true: `${colors.primary}80` }}
                  thumbColor={biometricEnabled ? colors.primary : colors.mutedForeground}
                  disabled={biometricToggling}
                />
              </View>
            )}
            {/*
              How long the app may sit unused before it locks.
              `lockPolicy.ts` has supported this from the start and there was no
              way to set it, so every customer was pinned to the default. Without
              a control, "Biometric unlock" means "prompt every single time you
              switch apps", which is what trains people to turn it off.

              The chosen duration now governs BOTH leaving the app and sitting
              idle with it open — see `idleLockDelayFor`. Previously it only
              applied to backgrounding, so choosing "After 1 minute" had no
              observable effect on an app left open on a desk.
            */}
            {Platform.OS !== 'web' && (
              <View style={[styles.row, { borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth, flexDirection: 'column', alignItems: 'stretch', gap: 10 }]}>
                <View style={styles.lockHeadRow}>
                  <View style={[styles.rowIcon, { backgroundColor: `${colors.primary}18` }]}>
                    <Feather name="clock" size={18} color={colors.primary} />
                  </View>
                  <View style={styles.rowText}>
                    <Text style={[styles.rowLabel, { color: colors.foreground }]}>Lock after</Text>
                    <Text style={[styles.rowHint, { color: colors.mutedForeground }]}>
                      {lockMode === 'never'
                        ? 'PulsePay stays unlocked'
                        : lockMode === 'immediately'
                          ? 'Locks as soon as you leave PulsePay'
                          : `${LOCK_MODE_LABELS[lockMode]} away or inactive`}
                    </Text>
                  </View>
                </View>
                <View style={styles.lockChips}>
                  {LOCK_MODES.map((mode) => {
                    const active = lockMode === mode;
                    return (
                      <TouchableOpacity
                        key={mode}
                        onPress={() => void handleLockModeChange(mode)}
                        style={[
                          styles.lockChip,
                          {
                            backgroundColor: active ? `${colors.primary}1E` : colors.background,
                            borderColor: active ? colors.primary : colors.border,
                          },
                        ]}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: active }}
                        accessibilityLabel={LOCK_MODE_LABELS[mode]}
                      >
                        <Text
                          style={[
                            styles.lockChipText,
                            { color: active ? colors.primary : colors.mutedForeground },
                          ]}
                        >
                          {LOCK_MODE_LABELS[mode]}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>
            )}
            <TouchableOpacity style={styles.row} onPress={handleSetPin}>
              <View style={[styles.rowIcon, { backgroundColor: `${colors.warning}18` }]}>
                <Feather name="hash" size={18} color={colors.warning} />
              </View>
              <Text style={[styles.rowLabel, { color: colors.foreground }]}>
                {user?.pinSet ? 'Change transaction PIN' : 'Set transaction PIN'}
              </Text>
              <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>
        </View>

        {/* Notifications */}
        {Platform.OS !== 'web' && (
          <View style={styles.section}>
            <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>NOTIFICATIONS</Text>
            <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              <View style={styles.row}>
                <View style={[styles.rowIcon, { backgroundColor: `${colors.success}18` }]}>
                  <Feather name="bell" size={18} color={colors.success} />
                </View>
                <View style={styles.rowText}>
                  <Text style={[styles.rowLabel, { color: colors.foreground }]}>
                    Transaction alerts
                  </Text>
                  <Text style={[styles.rowHint, { color: colors.mutedForeground }]}>
                    {push ? describePushState(push) : 'Checking…'}
                  </Text>
                </View>
                <Switch
                  value={push?.enabled ?? false}
                  onValueChange={handlePushToggle}
                  trackColor={{ false: colors.border, true: `${colors.primary}80` }}
                  thumbColor={push?.enabled ? colors.primary : colors.mutedForeground}
                  // Nothing to toggle where push cannot work at all.
                  disabled={pushToggling || !push || (!push.enabled && push.reason === 'unsupported')}
                />
              </View>
            </View>
          </View>
        )}

        {/* Account info */}
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>ACCOUNT</Text>
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
            <InfoRow label="KYC Tier" value={`Tier ${user?.kycTier ?? 0}`} />
            {user?.tag && <InfoRow label="Tag" value={`@${user.tag}`} />}
            {user?.referralCode && <InfoRow label="Referral code" value={user.referralCode} />}
          </View>
        </View>

        <TouchableOpacity
          style={[styles.logoutBtn, { backgroundColor: `${colors.destructive}12`, borderRadius: colors.radius }]}
          onPress={handleLogout}
        >
          <Feather name="log-out" size={18} color={colors.destructive} />
          <Text style={[styles.logoutText, { color: colors.destructive }]}>Sign out</Text>
        </TouchableOpacity>

        <View style={{ height: Platform.OS === 'web' ? 34 : insets.bottom + 40 }} />
      </ScrollView>
    </View>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={infoStyles.row}>
      <Text style={infoStyles.label}>{label}</Text>
      <Text style={infoStyles.value}>{value}</Text>
    </View>
  );
}

const infoStyles = StyleSheet.create({
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 12, paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#E2E8F0' },
  label: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, color: '#64748B' },
  value: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, color: '#0F172A' },
});

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 20 },
  section: { gap: 8 },
  sectionLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11, letterSpacing: 0.8 },
  card: { borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  appearanceRow: { padding: 14 },
  segmented: { flexDirection: 'row', gap: 4, backgroundColor: 'rgba(128,128,128,0.12)', borderRadius: 10, padding: 4 },
  segment: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 8 },
  segmentLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  lockHeadRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  lockChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  lockChip: { paddingHorizontal: 11, paddingVertical: 6, borderRadius: 20, borderWidth: 1 },
  lockChipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5 },
  profileRow: { flexDirection: 'row', alignItems: 'center', gap: 14, padding: 16 },
  avatar: { width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontFamily: 'Outfit_700Bold', fontSize: 18 },
  name: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  email: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: 2 },
  acct: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 2 },
  row: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12 },
  rowIcon: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  rowLabel: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  rowText: { flex: 1 },
  rowHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  logoutBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, padding: 14 },
  logoutText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
});
