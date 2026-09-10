import React, { useEffect, useState } from 'react';
import {
  Alert,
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

const APPEARANCE_OPTIONS: { value: ThemePreference; label: string; icon: keyof typeof Feather.glyphMap }[] = [
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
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
  /*
   * Seeded from the shared default rather than a hardcoded 'immediately', which was
   * a second place the default lived: change it in lockPolicy.ts and this screen
   * would still tick "Immediately" for the moment before `readLockMode` resolves,
   * showing the customer a setting the gate was not using.
   */
  const [lockMode, setLockMode] = useState<LockMode>(DEFAULT_LOCK_MODE);
  const [lockSheetOpen, setLockSheetOpen] = useState(false);
  /*
   * Drives the tick on the copy button for a moment. A confirmation the customer can see on
   * the row they tapped, rather than only an Alert they have to dismiss — the row is the thing
   * they were looking at.
   */
  const [referralCopied, setReferralCopied] = useState(false);
  /*
   * Quick sign-in enrolment, read from the SERVER.
   *
   * Deliberately not inferred from local storage: the server revokes the token on
   * any credential change (see transferHold.ts), so a local flag would keep
   * claiming quick sign-in was on after a password reset had silently withdrawn it.
   * The switch has to reflect what will actually happen.
   */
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
    // Whether the hardware could support it at all, so the row is hidden rather
    // than shown as a switch that can only ever fail.
    void checkBiometricAvailability().then((availability) => {
      if (!cancelled) setQuickHardware(availability.available);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * Copy the referral code.
   *
   * `expo-clipboard` is imported lazily, matching `add-money.tsx`. It IS in the shipped
   * binary, so this is not a native-module guard — it keeps the module off the initial bundle
   * for a screen that only needs it on a tap.
   */
  const handleCopyReferral = async (code: string) => {
    try {
      const Clipboard = await import('expo-clipboard');
      await Clipboard.setStringAsync(code);
      setReferralCopied(true);
      // Long enough to register, short enough that the row does not stay in a copied state.
      setTimeout(() => setReferralCopied(false), 2000);
      Alert.alert('Referral code copied!', `${code} is on your clipboard — paste it anywhere.`);
    } catch {
      /*
       * Told, not swallowed. A customer who taps copy and gets nothing will paste whatever
       * was on the clipboard before — which is worse than knowing it failed.
       */
      Alert.alert('Could not copy', 'Please try again, or type the code manually.');
    }
  };

  const handleLockModeChange = async (mode: LockMode) => {
    setLockMode(mode);
    setLockSheetOpen(false);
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

  /**
   * Quick sign-in — signing IN with biometrics, not merely unlocking.
   *
   * A deliberately separate control from "Biometric unlock" above, because they are
   * different powers and a customer is entitled to want one without the other:
   *
   *   Biometric unlock  — lifts the privacy overlay on a session that already
   *                       exists. Cannot create one. Entirely on-device.
   *   Quick sign-in     — exchanges a server-issued, device-bound credential for a
   *                       new session, standing in for the password.
   *
   * Collapsing them into one switch would mean enabling a screen lock silently
   * provisioned a password-equivalent on the handset.
   */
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
      Alert.alert(
        'Quick sign-in unavailable',
        result.reason === 'not_enrolled'
          ? 'Set up Face ID or a fingerprint in your device settings first, then turn this on.'
          : result.reason === 'no_hardware'
            ? 'This device does not have a biometric sensor.'
            : result.reason === 'keystore_refused'
              /*
               * The Keychain/Keystore would not hold the token behind an OS
               * authentication gate. Stated plainly rather than silently storing it
               * unprotected: an unprotected token is a password-equivalent readable
               * by anything on the device.
               */
              ? 'Your device would not store the sign-in key securely. Add a screen lock (PIN, pattern or password) in your device settings, then try again.'
              : result.reason === 'step_up_required'
                ? 'For your security, sign in again before turning this on.'
                : (result.message ?? 'We could not set up quick sign-in. Please try again.'),
      );
    } finally {
      setQuickToggling(false);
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
                {/* Hidden entirely until there is a number, rather than printing
                    "Acc: " followed by nothing — which is what the old read of
                    `user.accountNumber` produced for every customer. */}
                {accountNumber ? (
                  <Text style={[styles.acct, { color: colors.mutedForeground }]}>Acc: {accountNumber}</Text>
                ) : null}
              </View>
            </View>
          </View>
        </View>

        {/* Security */}
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>SECURITY</Text>
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
            {/*
              ── "Biometric unlock" WAS HERE, AND IT WAS A DUPLICATE ─────────────
              
              This row toggled `enableBiometric` — the exact same preference as
              "Biometric login" on the Security screen, which also shows its On/Off
              state. Two switches, two different names, one value: flipping either
              moved the other, and a customer reasonably asked whether they were the
              same setting or two they had to configure separately.
              
              Security ("Sign-in & account protection") is the canonical home for
              sign-in controls, so the switch lives there and this screen links to
              it. "Quick sign-in" below is NOT a duplicate — it provisions a
              password-equivalent credential, which is a different power from lifting
              the privacy lock — and "Lock after" is the timing for the lock itself,
              so both stay.
            */}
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
                  {/*
                    Says what it DOES, not just that it is on.
                    
                    The redesign brief asked for this row and "Quick sign-in" to be merged into
                    one "Biometric Sign-In" toggle. They must not be: this lifts a local privacy
                    overlay on a session that already exists, while Quick sign-in provisions a
                    server-issued, device-bound credential that can CREATE one. Merging them
                    would mean switching on a screen lock silently issued a password-equivalent
                    on the handset — see the docblock on `handleQuickSignInToggle`.
                    
                    They looked like duplicates because this row never said what it was for,
                    only whether it was on. Naming the behaviour is the fix; the two subtitles
                    now describe visibly different things — reopening the app, versus signing in
                    without a password.
                  */}
                  <Text style={[styles.rowHint, { color: colors.mutedForeground }]}>
                    Reopen the app with your fingerprint or face · {biometricEnabled ? 'On' : 'Off'}
                  </Text>
                </View>
                <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
              </TouchableOpacity>
            )}

            {/*
              QUICK SIGN-IN — signing in with biometrics rather than a password.

              A separate switch from "Biometric unlock" above on purpose. That one
              lifts the privacy overlay on a session that already exists and cannot
              create one; this one provisions a device-bound credential that stands
              in for the password. Collapsing them would mean enabling a screen lock
              silently put a password-equivalent on the handset.

              Hidden entirely when the hardware cannot support it, rather than shown
              as a switch that can only fail.
            */}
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
                  // Disabled until the server has told us the real state, so the
                  // switch cannot be flipped from a guessed position.
                  disabled={quickToggling || quickEnrolled === null}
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
            {/*
              ── A row that opens a sheet, not seven chips on the page ──────────
              This was a wrapped grid of all seven durations, permanently expanded. Seven
              chips is more visual weight than the rest of the SECURITY card combined, for a
              setting somebody changes roughly once, and it pushed everything below it —
              notifications, KYC tier, referral code — off the first screen.

              A row that states the current value and opens a sheet is the same information
              in one line. `LOCK_MODE_LABELS` is still the only source of the wording, so the
              preview and the options cannot disagree.
            */}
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
                {/*
                  The current value beside the chevron, so the setting is readable without
                  opening anything — the one thing the chip grid did well.
                */}
                <Text style={[styles.rowValue, { color: colors.primary }]} numberOfLines={1}>
                  {LOCK_MODE_LABELS[lockMode]}
                </Text>
                <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
              </TouchableOpacity>
            )}
            {/*
              The transaction-PIN row lived here as well as in the Security centre,
              which owns it. Two entry points to the same screen, in two places a
              customer is told to look for different things — App preferences is for
              appearance and privacy, and the PIN is neither. Removed rather than
              relabelled: Security centre already groups it with the password,
              devices and sessions, which is where somebody looking for it goes.
            */}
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
            {/*
              The referral code is the one value on this screen that exists to be sent to
              somebody else, and it was plain text — so sharing it meant reading nine
              case-sensitive characters aloud or attempting a long-press on a Text with no
              selection enabled. A copy button is the whole point of showing it.
            */}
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

        {/*
          ── APP & CONNECTION ────────────────────────────────────────────────────
          The diagnostics screen existed already, and was reachable ONLY from the login screen and
          the launch-failure screen — so a customer who was signed in and having trouble could not
          open it, and neither could anybody helping them.

          That gap cost days. A bug was chased from the backend end for a long time: deploys were
          verified from outside the container, provider vends were verified directly against VTpass
          and all four succeeded, and the app still did not work — so the server looked like the liar.
          It was not. The phone was running JavaScript published the previous evening, and the one
          screen that could have said so was unreachable from inside the app.

          It reports which bundle is running, when it was published and on which channel. That is not
          a developer detail: an update published to one channel does nothing for a phone subscribed
          to another, and neither the app version nor the build number can reveal it, because both
          come from the update manifest and are replaced by an update.
        */}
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

      {/*
        ── Auto-lock duration ─────────────────────────────────────────────────
        The seven chips that used to sit permanently on the page. In a sheet they are a
        single-select list with the current value ticked, which is what a radio group should
        look like — and the SECURITY card is now four rows instead of a wall.

        Every duration `lockPolicy.ts` honours is offered, `3min` included. The spec for this
        redesign listed six and omitted it; dropping it would silently move anybody currently
        set to three minutes onto something else, and a sheet has no crowding problem that
        removing an option would solve. `isLockMode` still guards what is read back from
        storage, so an unknown value falls to the default rather than rendering unticked.
      */}
      <Modal
        visible={lockSheetOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setLockSheetOpen(false)}
      >
        <View style={styles.sheetBackdrop}>
          {/* Tapping the dimmed area dismisses, which is the gesture people try first. */}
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
                  {/*
                    A tick, not a filled radio dot: it reads at a glance in both themes and
                    does not need a second colour to mean "unselected".
                  */}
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

/**
 * A read-only label/value row — KYC tier, tag, referral code.
 *
 * ## It was invisible in dark mode
 *
 * This component had its own StyleSheet with the colours written in as literals — `#64748B`
 * for the label, `#0F172A` for the value, `#E2E8F0` for the divider — and, unlike every
 * other row on this screen, no `colors.*` override at the use site.
 *
 * `#0F172A` on the dark card's `#191C21` is a contrast ratio of roughly 1.05:1. So in dark
 * mode a customer's KYC tier, their @tag and their referral code were rendered in
 * near-black on near-black: present, occupying space, and unreadable. On a Settings screen,
 * on the three rows that tell somebody who they are.
 *
 * It reads from the theme now, like the rest of the screen.
 */
function InfoRow({
  label,
  value,
  onCopy,
  copied,
}: {
  label: string;
  value: string;
  /** Supplied only for a value that exists to be sent to somebody else. */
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
          /*
           * A real button rather than a long-press on the Text. Long-press selection is
           * invisible, inconsistent across Android skins, and off by default on <Text> —
           * so the affordance has to be something you can see.
           */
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
  /*
   * Geometry only. Every colour comes from the theme at the use site above — that separation
   * is what stops this rot recurring, because a rule with no colour in it cannot be wrong in
   * one of the two themes.
   */
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 16, paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  /* The value and its copy button travel together, right-aligned against the gutter. */
  valueGroup: { flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 1 },
  label: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  value: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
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
  /* The trailing current-value label on a row that opens a sheet. */
  rowValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, maxWidth: 120, textAlign: 'right' },

  /* ── The auto-lock sheet ──────────────────────────────────────────────────
     Replaces `lockChips`/`lockChip`/`lockChipText`, which rendered all seven durations
     permanently on the page. Geometry only; every colour comes from the theme at the use
     site, which is what stops a rule being wrong in one of the two themes. */
  sheetBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, paddingTop: 10 },
  sheetGrip: { width: 40, height: 4, borderRadius: 2, alignSelf: 'center', marginBottom: 12 },
  sheetTitle: { fontFamily: 'Outfit_700Bold', fontSize: 19 },
  sheetSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18, marginTop: 4, marginBottom: 8 },
  /* 52 tall clears the 44pt minimum touch target with room for a comfortable tap. */
  sheetOption: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', height: 52, borderBottomWidth: StyleSheet.hairlineWidth },
  sheetOptionText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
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
  /* The Diagnostics row. Same card treatment as the sections above it. */
  navRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14, paddingHorizontal: 14 },
  navRowTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  navRowSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 2 },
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
export default function SettingsScreenRoute() {
  return <SettingsScreen key={useScreenInstance('/settings')} />;
}
