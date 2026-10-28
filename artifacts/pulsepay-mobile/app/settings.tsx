import React, { useEffect, useState } from 'react';
import {
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  Modal,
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
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { useThemePreference, type ThemePreference } from '@/context/ThemeContext';
import { Avatar } from '@/components/Avatar';
import { initials } from '@/lib/profileLogic';
import {
  DEFAULT_LOCK_MODE,
  LOCK_MODES,
  LOCK_MODE_LABELS,
  checkBiometricAvailability,
  readLockMode,
  writeLockMode,
  type LockMode,
} from '@/lib/appLock';
import { api } from '@/lib/api';
import { enablePush, getPushState } from '@/lib/notifications';
import { describePushState, type PushState } from '@/lib/notificationsLogic';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { appAlert } from '@/lib/appDialog';

const APPEARANCE_OPTIONS: { value: ThemePreference; label: string; icon: keyof typeof Feather.glyphMap }[] = [
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
  { value: 'violet', label: 'Violet', icon: 'droplet' },
  { value: 'graphite', label: 'Graphite', icon: 'square' },
  { value: 'system', label: 'System', icon: 'smartphone' },
];

function SettingsScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const {
    user,
    logout,
    biometricEnabled,
    enableBiometric,
    disableBiometric,
    enableBiometricLogin,
    disableBiometricLogin,
  } = useAuth();
  const { accountNumber } = useAccountNumber();
  const { preference, setPreference } = useThemePreference();
  const [biometricToggling, setBiometricToggling] = useState(false);
  const [push, setPush] = useState<PushState | null>(null);
  const [pushToggling, setPushToggling] = useState(false);
  const [lockMode, setLockMode] = useState<LockMode>(DEFAULT_LOCK_MODE);
  const [lockSheetOpen, setLockSheetOpen] = useState(false);
  const [referralCopied, setReferralCopied] = useState(false);
  const [quickEnrolled, setQuickEnrolled] = useState<boolean | null>(null);
  const [quickToggling, setQuickToggling] = useState(false);
  const [quickHardware, setQuickHardware] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void readLockMode().then((mode) => {
      if (!cancelled) setLockMode(mode);
    });
    void api
      .get<{ enrolled: boolean }>('/api/auth/biometric/status')
      .then((status) => {
        if (!cancelled) setQuickEnrolled(status.enrolled);
      })
      .catch(() => {
        if (!cancelled) setQuickEnrolled(false);
      });
    void checkBiometricAvailability().then((availability) => {
      if (!cancelled) setQuickHardware(availability.available);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleCopyReferral = async (code: string) => {
    try {
      const Clipboard = await import('expo-clipboard');
      await Clipboard.setStringAsync(code);
      setReferralCopied(true);
      setTimeout(() => setReferralCopied(false), 2000);
      appAlert('Referral code copied!', `${code} is on your clipboard — paste it anywhere.`);
    } catch {
      appAlert('Could not copy', 'Please try again, or type the code manually.');
    }
  };

  const handleLockModeChange = async (mode: LockMode) => {
    setLockMode(mode);
    setLockSheetOpen(false);
    await writeLockMode(mode);
  };

  useEffect(() => {
    let cancelled = false;
    void getPushState().then((state) => {
      if (!cancelled) setPush(state);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handlePushToggle = async (value: boolean) => {
    setPushToggling(true);
    try {
      if (!value) {
        appAlert(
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
        appAlert(
          'Notifications are blocked',
          'PulsePay cannot ask again. Allow notifications for PulsePay in your device settings to be told about transactions.',
          [
            { text: 'Not now', style: 'cancel' },
            { text: 'Open settings', onPress: () => void Linking.openSettings() },
          ],
        );
      } else if (next.reason === 'no_token') {
        appAlert(
          'Could not register this device',
          'You allowed notifications, but this device could not be registered for delivery. This is expected on a simulator.',
        );
      }
    } finally {
      setPushToggling(false);
    }
  };

  const handleBiometricToggle = async (value: boolean) => {
    setBiometricToggling(true);
    try {
      if (!value) {
        await disableBiometric();
        return;
      }
      const availability = await enableBiometric();
      if (!availability.available) {
        appAlert(
          'Biometrics unavailable',
          availability.reason === 'not_enrolled'
            ? 'Set up Face ID or a fingerprint in your device settings first, then turn this on.'
            : availability.reason === 'no_hardware'
              ? 'This device does not have a biometric sensor. Your password will be used to unlock PulsePay.'
              : 'We could not enable biometrics on this device. Your password will be used to unlock PulsePay.',
          undefined,
          { tone: 'warning', icon: 'unlock' },
        );
      }
    } finally {
      setBiometricToggling(false);
    }
  };

  const handleQuickSignInToggle = async (value: boolean) => {
    setQuickToggling(true);
    try {
      if (!value) {
        await disableBiometricLogin();
        setQuickEnrolled(false);
        return;
      }
      const result = await enableBiometricLogin();
      if (result.enrolled) {
        setQuickEnrolled(true);
        return;
      }
      setQuickEnrolled(false);
      appAlert(
        'Quick sign-in unavailable',
        result.reason === 'not_enrolled'
          ? 'Set up Face ID or a fingerprint in your device settings first, then turn this on.'
          : result.reason === 'no_hardware'
            ? 'This device does not have a biometric sensor.'
            : result.reason === 'keystore_refused'
              ? 'Your device would not store the sign-in key securely. Add a screen lock (PIN, pattern or password) in your device settings, then try again.'
              : result.reason === 'step_up_required'
                ? 'For your security, sign in again before turning this on.'
                : (result.message ?? 'We could not set up quick sign-in. Please try again.'),
        undefined,
        { tone: 'warning', icon: 'unlock' },
      );
    } finally {
      setQuickToggling(false);
    }
  };

  const handleLogout = () => {
    appAlert(
      'Sign out?',
      'You will need your password, or quick sign-in, to get back in.',
      [
        {
          text: 'Sign out',
          style: 'destructive',
          onPress: async () => {
            await logout();
            router.replace('/(auth)/login');
          },
        },
        { text: 'Cancel', style: 'cancel' },
      ],
      { icon: 'log-out' },
    );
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
        {}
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

        {}
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>PROFILE</Text>
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
            <View style={styles.profileRow}>
              {}
              <Avatar url={user?.profileImageUrl} size={52} fallback={initials(user ?? {})} radius={26} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.name, { color: colors.foreground }]}>{user?.firstName} {user?.lastName}</Text>
                <Text style={[styles.email, { color: colors.mutedForeground }]}>{user?.email}</Text>
                {}
                {accountNumber ? (
                  <Text style={[styles.acct, { color: colors.mutedForeground }]}>Acc: {accountNumber}</Text>
                ) : null}
              </View>
            </View>
          </View>
        </View>

        {}
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>SECURITY</Text>
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
            {}
            {Platform.OS !== 'web' && (
              <TouchableOpacity
                style={[styles.row, { borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth }]}
                onPress={() => router.push('/security')}
                accessibilityRole="button"
                testID="settings-open-security"
              >
                <View style={[styles.rowIcon, { backgroundColor: `${colors.primary}18` }]}>
                  <Feather name="lock" size={18} color={colors.primary} />
                </View>
                <View style={styles.rowText}>
                  <Text style={[styles.rowLabel, { color: colors.foreground }]}>Biometric unlock</Text>
                  {}
                  <Text style={[styles.rowHint, { color: colors.mutedForeground }]}>
                    Reopen the app with your fingerprint or face · {biometricEnabled ? 'On' : 'Off'}
                  </Text>
                </View>
                <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
              </TouchableOpacity>
            )}

            {}
            {Platform.OS !== 'web' && quickHardware && (
              <View style={[styles.row, { borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth }]}>
                <View style={[styles.rowIcon, { backgroundColor: `${colors.primary}18` }]}>
                  <Feather name="user-check" size={18} color={colors.primary} />
                </View>
                <View style={styles.rowText}>
                  <Text style={[styles.rowLabel, { color: colors.foreground }]}>Quick sign-in</Text>
                  <Text style={[styles.rowHint, { color: colors.mutedForeground }]}>
                    Sign in with your face or fingerprint instead of your password
                  </Text>
                </View>
                <Switch
                  value={quickEnrolled === true}
                  onValueChange={handleQuickSignInToggle}
                  trackColor={{ false: colors.border, true: `${colors.primary}80` }}
                  thumbColor={quickEnrolled ? colors.primary : colors.mutedForeground}
                  disabled={quickToggling || quickEnrolled === null}
                />
              </View>
            )}
            {}
            {}
            {Platform.OS !== 'web' && (
              <TouchableOpacity
                style={[styles.row, { borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth }]}
                onPress={() => setLockSheetOpen(true)}
                accessibilityRole="button"
                accessibilityLabel={`Auto-lock app, currently ${LOCK_MODE_LABELS[lockMode]}`}
                testID="settings-open-lock-sheet"
              >
                <View style={[styles.rowIcon, { backgroundColor: `${colors.primary}18` }]}>
                  <Feather name="clock" size={18} color={colors.primary} />
                </View>
                <View style={styles.rowText}>
                  <Text style={[styles.rowLabel, { color: colors.foreground }]}>Auto-Lock App</Text>
                  <Text style={[styles.rowHint, { color: colors.mutedForeground }]}>
                    {lockMode === 'never'
                      ? 'PulsePay stays unlocked'
                      : lockMode === 'immediately'
                        ? 'Locks as soon as you leave PulsePay'
                        : `${LOCK_MODE_LABELS[lockMode]} away or inactive`}
                  </Text>
                </View>
                {}
                <Text style={[styles.rowValue, { color: colors.primary }]} numberOfLines={1}>
                  {LOCK_MODE_LABELS[lockMode]}
                </Text>
                <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
              </TouchableOpacity>
            )}
            {}
          </View>
        </View>

        {}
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
                  disabled={pushToggling || !push || (!push.enabled && push.reason === 'unsupported')}
                />
              </View>
            </View>
          </View>
        )}

        {}
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>ACCOUNT</Text>
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
            <InfoRow label="KYC Tier" value={`Tier ${user?.kycTier ?? 0}`} />
            {user?.tag && <InfoRow label="Tag" value={`@${user.tag}`} />}
            {}
            {user?.referralCode && (
              <InfoRow
                label="Referral code"
                value={user.referralCode}
                onCopy={() => void handleCopyReferral(user.referralCode!)}
                copied={referralCopied}
              />
            )}
          </View>
        </View>

        {}
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>APP &amp; CONNECTION</Text>
          <TouchableOpacity
            style={[
              styles.card,
              styles.navRow,
              { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius },
            ]}
            onPress={() => router.push('/diagnostics')}
            accessibilityRole="button"
            accessibilityLabel="App and connection diagnostics"
            testID="settings-diagnostics"
          >
            <Feather name="activity" size={18} color={colors.mutedForeground} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.navRowTitle, { color: colors.foreground }]}>Diagnostics</Text>
              <Text style={[styles.navRowSub, { color: colors.mutedForeground }]}>
                App version, update status and what the app can reach
              </Text>
            </View>
            <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
          </TouchableOpacity>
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

      {}
      <Modal
        visible={lockSheetOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setLockSheetOpen(false)}
      >
        <View style={styles.sheetBackdrop}>
          {}
          <TouchableOpacity
            style={StyleSheet.absoluteFill}
            activeOpacity={1}
            onPress={() => setLockSheetOpen(false)}
            accessibilityLabel="Close"
          />
          <View
            style={[
              styles.sheet,
              {
                backgroundColor: colors.card,
                borderColor: colors.border,
                paddingBottom: Math.max(insets.bottom, 12) + 12,
              },
            ]}
          >
            <View style={[styles.sheetGrip, { backgroundColor: colors.border }]} />
            <Text style={[styles.sheetTitle, { color: colors.foreground }]}>Auto-Lock App</Text>
            <Text style={[styles.sheetSub, { color: colors.mutedForeground }]}>
              How long PulsePay waits before asking for your fingerprint, face or password
              again. Your session stays signed in either way.
            </Text>

            {LOCK_MODES.map((mode) => {
              const active = lockMode === mode;
              return (
                <TouchableOpacity
                  key={mode}
                  onPress={() => void handleLockModeChange(mode)}
                  style={[styles.sheetOption, { borderBottomColor: colors.border }]}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: active }}
                  accessibilityLabel={LOCK_MODE_LABELS[mode]}
                  testID={`lock-option-${mode}`}
                >
                  <Text
                    style={[
                      styles.sheetOptionText,
                      { color: active ? colors.primary : colors.foreground },
                    ]}
                  >
                    {LOCK_MODE_LABELS[mode]}
                  </Text>
                  {}
                  {active && <Feather name="check" size={18} color={colors.primary} />}
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
      </Modal>
    </View>
  );
}

function InfoRow({
  label,
  value,
  onCopy,
  copied,
}: {
  label: string;
  value: string;
  onCopy?: () => void;
  copied?: boolean;
}) {
  const colors = useColors();
  return (
    <View style={[infoStyles.row, { borderBottomColor: colors.border }]}>
      <Text style={[infoStyles.label, { color: colors.mutedForeground }]}>{label}</Text>
      <View style={infoStyles.valueGroup}>
        <Text style={[infoStyles.value, { color: colors.foreground }]}>{value}</Text>
        {onCopy && (
          <TouchableOpacity
            onPress={onCopy}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={`Copy ${label}`}
            testID="settings-copy-referral"
          >
            <Feather
              name={copied ? 'check' : 'copy'}
              size={16}
              color={copied ? colors.success : colors.primary}
            />
          </TouchableOpacity>
        )}
      </View>
    </View>
  );
}

const infoStyles = StyleSheet.create({
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 16, paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  valueGroup: { flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 1 },
  label: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  value: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 20 },
  section: { gap: 8 },
  sectionLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11, letterSpacing: 0.8 },
  card: { borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  appearanceRow: { padding: 14 },
  // Five choices, so they wrap into two rows instead of squeezing into one.
  segmented: { flexDirection: 'row', flexWrap: 'wrap', gap: 4, backgroundColor: 'rgba(128,128,128,0.12)', borderRadius: 10, padding: 4 },
  segment: { flexGrow: 1, flexBasis: '30%', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 8 },
  segmentLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  rowValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, maxWidth: 120, textAlign: 'right' },

  sheetBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, paddingTop: 10 },
  sheetGrip: { width: 40, height: 4, borderRadius: 2, alignSelf: 'center', marginBottom: 12 },
  sheetTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 19 },
  sheetSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18, marginTop: 4, marginBottom: 8 },
  sheetOption: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', height: 52, borderBottomWidth: StyleSheet.hairlineWidth },
  sheetOptionText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  profileRow: { flexDirection: 'row', alignItems: 'center', gap: 14, padding: 16 },
  avatar: { width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  name: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  email: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: 2 },
  acct: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 2 },
  row: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12 },
  rowIcon: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  rowLabel: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  rowText: { flex: 1 },
  rowHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  logoutBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, padding: 14 },
  logoutText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  navRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14, paddingHorizontal: 14 },
  navRowTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  navRowSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 2 },
});

export default function SettingsScreenRoute() {
  return <SettingsScreen key={useScreenInstance('/settings')} />;
}
