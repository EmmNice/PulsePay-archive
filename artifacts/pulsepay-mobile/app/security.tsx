import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  Switch,
} from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { MenuIcon } from '@/components/MenuList';
import { useColors } from '@/hooks/useColors';
import { useBalanceVisibility } from '@/hooks/useBalanceVisibility';
import { useScreenshotBlocking } from '@/lib/secureScreen';
import { hasAppPasscode, removeAppPasscode } from '@/lib/appPasscode';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { PinSheet } from '@/components/PinSheet';
import { api, ApiError } from '@/lib/api';
import { formatRelativeTime } from '@/lib/time';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import {
  checkTxnBiometricAvailability,
  disableTxnBiometric,
  enrollTxnBiometric,
  isTxnBiometricEnrolledHere,
  txnBiometricLabel,
} from '@/lib/biometricPinAuth';
import {
  deviceIconName,
  deviceName,
  partitionSessions,
  securityPosture,
  validatePasswordChange,
  type SessionRow,
} from '@/lib/securityLogic';
import { appAlert } from '@/lib/appDialog';
import { PROTECTION_KEY, securityApi } from '@/lib/securityProtection';

const SESSIONS_KEY = ['sessions'] as const;

function SecurityCenterScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user, biometricEnabled, enableBiometric, disableBiometric } = useAuth();
  const balance = useBalanceVisibility();
  const screenshots = useScreenshotBlocking();
  const [passcodeOn, setPasscodeOn] = useState(false);
  useFocusEffect(
    useCallback(() => {
      void hasAppPasscode(user?.id != null ? String(user.id) : null).then(setPasscodeOn);
    }, [user?.id]),
  );
  const qc = useQueryClient();

  const [biometricBusy, setBiometricBusy] = useState(false);

  /*
   * Biometric approval of the TRANSACTION PIN — separate from "Biometric login"
   * below it, which unlocks the APP. This one is a shortcut to the PIN itself,
   * for transfers, card funding, card reveal and card termination. See
   * lib/biometricPinAuth.ts and api-server/src/biometricPin.ts for why they are
   * deliberately two different credentials.
   */
  const [txnBioAvailable, setTxnBioAvailable] = useState(false);
  const [txnBioLabel, setTxnBioLabel] = useState('biometrics');
  const [txnBioEnrolledHere, setTxnBioEnrolledHere] = useState(false);
  const [txnBioBusy, setTxnBioBusy] = useState(false);
  // Enrolling REQUIRES the current transaction PIN — shown inline rather than in
  // a separate screen, since it is a one-off keypad and nothing else on this
  // screen needs to be reachable while it is open.
  const [showTxnBioPinPad, setShowTxnBioPinPad] = useState(false);
  const [txnBioPinError, setTxnBioPinError] = useState('');

  useEffect(() => {
    void (async () => {
      const [avail, enrolledHere] = await Promise.all([
        checkTxnBiometricAvailability(),
        isTxnBiometricEnrolledHere(),
      ]);
      setTxnBioAvailable(avail.available);
      if (avail.available) setTxnBioLabel(txnBiometricLabel(avail.kind));
      setTxnBioEnrolledHere(enrolledHere);
    })();
  }, []);

  const toggleTxnBiometric = async (value: boolean) => {
    if (!value) {
      setTxnBioBusy(true);
      try {
        await disableTxnBiometric();
        setTxnBioEnrolledHere(false);
      } finally {
        setTxnBioBusy(false);
      }
      return;
    }
    if (!txnBioAvailable) {
      appAlert(
        `${txnBioLabel} unavailable`,
        'Set up Face ID or a fingerprint in your device settings first, then try again.',
      );
      return;
    }
    if (!hasPin) {
      appAlert(
        'Set your transaction PIN first',
        'Biometric approval is a shortcut to your transaction PIN, so the PIN has to exist before it can be enrolled.',
        [
          { text: 'Not now', style: 'cancel' },
          { text: 'Set PIN', onPress: () => router.push('/(auth)/pin-setup') },
        ],
      );
      return;
    }
    // Enrolling proves knowledge of the PIN — the server re-verifies it through
    // the real lockout-and-attempts gate, so this is not a decorative check.
    setTxnBioPinError('');
    setShowTxnBioPinPad(true);
  };

  const submitTxnBioEnrol = async (pin: string) => {
    setTxnBioBusy(true);
    setTxnBioPinError('');
    try {
      const result = await enrollTxnBiometric(pin);
      if (result.enrolled) {
        setShowTxnBioPinPad(false);
        setTxnBioEnrolledHere(true);
        return;
      }
      if (result.reason === 'refused' && result.code) {
        // WRONG_PIN carries attempts remaining in `result.message` already —
        // `enrollTxnBiometric` forwards the server's own copy verbatim.
        setTxnBioPinError(result.message ?? 'Incorrect transaction PIN.');
        return;
      }
      setShowTxnBioPinPad(false);
      appAlert(
        `Could not enable ${txnBioLabel}`,
        result.message ?? 'Please try again in a moment.',
      );
    } finally {
      setTxnBioBusy(false);
    }
  };

  // The server's presence flag, not a hash it never sends. Reading
  // `user.transferPinHash` here made this permanently false — see lib/types.ts.
  const hasPin = !!user?.hasPin;
  const kycTier = user?.kycTier ?? 0;
  const posture = securityPosture(hasPin, kycTier);

  // Duress PIN and Emergency Lock. The server never reports a duress restriction here.
  const protectionQ = useQuery({ queryKey: PROTECTION_KEY, queryFn: securityApi.protection, retry: 1 });
  const locked = !!protectionQ.data?.emergencyLock.active;
  const recoveryOpen = !!protectionQ.data?.recovery;

  const sessionsQ = useQuery({
    queryKey: SESSIONS_KEY,
    queryFn: () => api.get<SessionRow[]>('/api/sessions'),
    retry: 1,
  });
  const { others } = partitionSessions(sessionsQ.data ?? []);

  const revokeOne = useMutation({
    mutationFn: (id: number) => api.delete(`/api/sessions/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: SESSIONS_KEY }),
  });
  const revokeOthers = useMutation({
    mutationFn: () => api.delete('/api/sessions'),
    onSuccess: () => qc.invalidateQueries({ queryKey: SESSIONS_KEY }),
  });

  const toggleBiometric = async (value: boolean) => {
    // Biometrics and the app passcode are alternatives: turning biometrics on switches the passcode off.
    if (value && passcodeOn) {
      appAlert(
        'Switch to biometrics?',
        'Turning on biometrics switches off your app passcode. You can still use your password if biometrics fail.',
        [
          { text: 'Keep passcode', style: 'cancel' },
          {
            text: 'Use biometrics',
            onPress: () => {
              void (async () => {
                setBiometricBusy(true);
                try {
                  const availability = await enableBiometric();
                  if (!availability.available) {
                    appAlert(
                      'Biometrics unavailable',
                      'Set up Face ID or a fingerprint in your device settings first, then try again.',
                    );
                    return;
                  }
                  await removeAppPasscode();
                  setPasscodeOn(false);
                } finally {
                  setBiometricBusy(false);
                }
              })();
            },
          },
        ],
      );
      return;
    }
    setBiometricBusy(true);
    try {
      if (value) {
        const availability = await enableBiometric();
        if (!availability.available) {
          appAlert(
            'Biometrics unavailable',
            'Set up Face ID or a fingerprint in your device settings first, then try again.',
          );
        }
      } else {
        await disableBiometric();
      }
    } finally {
      setBiometricBusy(false);
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Security" subtitle="Sign-in & account protection" />
      <KeyboardAwareScrollViewCompat
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {/* Posture: only when something needs doing, as on Kuda's security screen. */}
        {!posture.secure ? (
        <View
          style={[
            styles.posture,
            {
              backgroundColor: posture.secure ? `${colors.success}12` : `${colors.warning}12`,
              borderColor: posture.secure ? `${colors.success}40` : `${colors.warning}40`,
            },
          ]}
        >
          <View
            style={[
              styles.postureIcon,
              { backgroundColor: posture.secure ? `${colors.success}20` : `${colors.warning}20` },
            ]}
          >
            <Feather name="shield" size={20} color={posture.secure ? colors.success : colors.warning} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[styles.postureTitle, { color: colors.foreground }]}>{posture.title}</Text>
            <Text style={[styles.postureText, { color: colors.mutedForeground }]}>{posture.message}</Text>
            {!hasPin ? (
              <Button
                title="Set your transaction PIN"
                variant="outline"
                size="sm"
                onPress={() => router.push('/(auth)/pin-setup')}
                style={{ marginTop: 12, alignSelf: 'flex-start' }}
              />
            ) : kycTier === 0 ? (
              <Button
                title="Verify your identity"
                variant="outline"
                size="sm"
                onPress={() => router.push('/kyc')}
                style={{ marginTop: 12, alignSelf: 'flex-start' }}
              />
            ) : null}
          </View>
        </View>
        ) : null}

        {/*
          One flat list, as on Kuda's Security screen: no cards and no section headings.
          Named "Transaction PIN", and it says what it does NOT cover: the card PIN, set per card,
          is for ATM, POS and online card payments. Separate from your card PIN.
        */}
        <View style={styles.list}>
          <Row
            first
            icon="unlock"
            title="Biometrics"
            subtitle="Open the app with your face or fingerprint"
            toggle={biometricEnabled}
            trailing={biometricBusy ? 'loading' : undefined}
            onPress={() => toggleBiometric(!biometricEnabled)}
            colors={colors}
          />
          <Row
            icon="grid"
            title="App passcode"
            subtitle={passcodeOn ? 'On. 6 digits to open the app' : '6 digits to open the app'}
            badge={passcodeOn ? undefined : { label: 'Off', tone: colors.mutedForeground }}
            onPress={() => router.push('/app-passcode')}
            colors={colors}
          />
          <Row
            icon="key"
            title="Transaction PIN"
            subtitle={hasPin ? 'The 4 digits that approve payments' : 'Set the PIN that approves payments'}
            badge={hasPin ? undefined : { label: 'Not set', tone: colors.warning }}
            onPress={() => router.push(hasPin ? '/pin-change' : '/(auth)/pin-setup')}
            colors={colors}
          />
          <Row
            icon="eye-off"
            title="Private Mode"
            subtitle="Hide your balance on screen"
            toggle={balance.masked}
            onPress={balance.toggle}
            colors={colors}
          />
          <Row
            icon="camera-off"
            title="Block screenshots"
            subtitle={
              screenshots.enabled
                ? 'On. Screenshots and screen recording are blocked in the app'
                : 'Off. Screenshots and screen recording are allowed'
            }
            toggle={screenshots.enabled}
            onPress={screenshots.toggle}
            colors={colors}
          />
          <Row
            icon="smartphone"
            title={`${txnBioLabel.charAt(0).toUpperCase()}${txnBioLabel.slice(1)} for payments`}
            subtitle={
              !txnBioAvailable
                ? 'Set up a fingerprint on your phone first'
                : txnBioEnrolledHere
                  ? 'Approve payments with your face or fingerprint'
                  : 'Approve payments without typing your PIN'
            }
            toggle={txnBioEnrolledHere}
            trailing={txnBioBusy ? 'loading' : undefined}
            onPress={() => toggleTxnBiometric(!txnBioEnrolledHere)}
            colors={colors}
          />
          {/*
            No face-enrollment row: face checks are run by PulsePay when they are needed (account
            recovery), against the photo on the customer's BVN/NIN record. Nothing to set up here.
          */}
          <Row
            icon="shield"
            title="Duress PIN"
            subtitle="A second PIN that quietly stops money leaving if you are forced to pay"
            badge={protectionQ.data?.duressPin.set ? { label: 'On', tone: colors.success } : undefined}
            onPress={() => router.push('/duress-pin')}
            colors={colors}
          />
          {locked || recoveryOpen ? (
            <Row
              icon="unlock"
              title="Recover account"
              subtitle={locked ? 'Your account is in emergency lock. Verify it is you to unlock it' : 'Finish the recovery PulsePay support started'}
              badge={locked ? { label: 'Locked', tone: colors.destructive } : undefined}
              onPress={() => router.push('/account-recovery')}
              colors={colors}
              last
            />
          ) : (
            <Row
              icon="lock"
              title="Emergency lock"
              subtitle="Lost your phone or think someone is in your account? Lock it now"
              onPress={() => router.push('/emergency-lock')}
              colors={colors}
              last
            />
          )}

        </View>

        {/*
          A sheet over this screen, not a card wedged into it.
          
          This used to render `PinPad` inline in the ScrollView, so a numeric keypad
          appeared between "Face unlock for payments" and "Where you're signed in",
          with the sessions list still scrolling underneath and nothing indicating the
          rest of the screen was inert. See components/PinSheet.
        */}
        <PinSheet
          visible={showTxnBioPinPad}
          onDismiss={() => { setShowTxnBioPinPad(false); setTxnBioPinError(''); }}
          onComplete={submitTxnBioEnrol}
          label={`Enter your transaction PIN to enable ${txnBioLabel}`}
          subtitle="This proves the PIN once so you can pay with your face afterwards."
          error={txnBioPinError}
          loading={txnBioBusy}
          testID="sheet-txn-bio-pin"
        />

        {/* Sessions */}
        <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Devices</Text>
        <Text style={[styles.sectionHint, { color: colors.mutedForeground }]}>
          Sign out any device you don't recognise.
        </Text>
        {sessionsQ.isLoading ? (
          <ActivityIndicator style={{ marginTop: 20 }} color={colors.primary} />
        ) : sessionsQ.isError ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, padding: 16 }]}>
            <Text style={[styles.errorText, { color: colors.foreground }]}>We couldn't load your devices.</Text>
            <TouchableOpacity onPress={() => sessionsQ.refetch()}>
              <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : (sessionsQ.data ?? []).length === 0 ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, padding: 16 }]}>
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
              No active sessions recorded yet.
            </Text>
          </View>
        ) : (
          <>
            <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
              {(sessionsQ.data ?? []).map((s, i, arr) => (
                <View
                  key={s.id}
                  style={[
                    styles.sessionRow,
                    i < arr.length - 1 && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
                  ]}
                >
                  {/* Branded tile, matching the rows above and the Settings screen. */}
                  <MenuIcon name={deviceIconName(s.deviceInfo) as keyof typeof Feather.glyphMap} />
                  <View style={{ flex: 1 }}>
                    <View style={styles.sessionTop}>
                      {/*
                        `deviceModel` is absent from every response today, so this reads
                        exactly as it did before. It is passed now so that the screen
                        needs no change on the day the server starts sending one — see
                        `sanitiseDeviceModel` in lib/securityLogic.ts for what is still
                        blocking that, which is a native module AND a decision.
                      */}
                      <Text style={[styles.sessionName, { color: colors.foreground }]} numberOfLines={1}>
                        {deviceName(s.deviceInfo, s.deviceModel)}
                      </Text>
                      {s.isCurrent && (
                        <View style={[styles.thisBadge, { backgroundColor: `${colors.success}18` }]}>
                          <Text style={[styles.thisBadgeText, { color: colors.success }]}>This device</Text>
                        </View>
                      )}
                    </View>
                    <Text style={[styles.sessionMeta, { color: colors.mutedForeground }]} numberOfLines={1}>
                      {s.ipAddress ? `${s.ipAddress} · ` : ''}
                      {s.lastActive ? `active ${formatRelativeTime(s.lastActive)}` : 'activity unknown'}
                    </Text>
                  </View>
                  {!s.isCurrent && (
                    <TouchableOpacity
                      onPress={() => revokeOne.mutate(s.id)}
                      disabled={revokeOne.isPending}
                      style={[styles.signOutBtn, { borderColor: colors.border }]}
                    >
                      <Text style={[styles.signOutText, { color: colors.foreground }]}>Sign out</Text>
                    </TouchableOpacity>
                  )}
                </View>
              ))}
            </View>
            {others.length > 0 && (
              <Button
                title={`Sign out of all other devices (${others.length})`}
                variant="outline"
                onPress={() =>
                  appAlert(
                    'Sign out other devices?',
                    'This will end your session on every device except this one.',
                    [
                      { text: 'Cancel', style: 'cancel' },
                      { text: 'Sign out', style: 'destructive', onPress: () => revokeOthers.mutate() },
                    ],
                  )
                }
                loading={revokeOthers.isPending}
                style={{ marginTop: 12 }}
              />
            )}
          </>
        )}
      </KeyboardAwareScrollViewCompat>
    </View>
  );
}

function Row({
  icon,
  title,
  subtitle,
  badge,
  toggle,
  trailing,
  onPress,
  colors,
  first,
  last,
}: {
  icon: keyof typeof Feather.glyphMap;
  title: string;
  subtitle: string;
  badge?: { label: string; tone: string };
  /** An on/off setting: shows a switch in place of the arrow. The row's onPress flips it. */
  toggle?: boolean;
  trailing?: 'chevron-right' | 'x' | 'loading';
  onPress: () => void;
  colors: ReturnType<typeof useColors>;
  first?: boolean;
  last?: boolean;
}) {
  return (
    <TouchableOpacity
      style={[
        styles.row,
        /*
         * The first row carries the card's own top radius.
         *
         * The card is `overflow: 'hidden'` with a 16pt radius, so it clips whatever
         * renders inside it — including this row's pressed-state background, which
         * arrives as a square and gets cut by the curve. On the top row of the card
         * that reads as the corner briefly squaring off under a finger, and
         * 'Transaction PIN' is the row it happens on because it is the row people
         * press most. Matching the radius here means the row's own background follows
         * the curve instead of being trimmed to it.
         */
        first && { borderTopLeftRadius: CARD_RADIUS, borderTopRightRadius: CARD_RADIUS },
        last && { borderBottomLeftRadius: CARD_RADIUS, borderBottomRightRadius: CARD_RADIUS },
      ]}
      onPress={onPress}
      accessibilityRole={toggle === undefined ? 'button' : 'switch'}
      accessibilityState={toggle === undefined ? undefined : { checked: toggle }}
    >
      {/*
        Branded tile, not a grey one.

        `colors.muted` made every icon on the screen the same neutral block, so the
        card read as a list of identical rows and nothing carried the product's
        colour. At 18/255 alpha the tint sits under the glyph without competing with
        the row title, and it is the same treatment the Settings screen already uses —
        two security-adjacent screens should not look like they came from different
        apps.
      */}
      <MenuIcon name={icon} />
      <View style={{ flex: 1 }}>
        <Text style={[styles.rowTitle, { color: colors.foreground }]}>{title}</Text>
        <Text style={[styles.rowSub, { color: colors.mutedForeground }]}>{subtitle}</Text>
      </View>
      {/*
        The status pill and the chevron are one group, 8pt apart.

        They were siblings of the row itself, so the row's 12pt gap applied between
        them and the pill floated the same distance from the chevron as the icon tile
        does from the title — reading as a third column rather than as a state
        attached to this row. Grouping them fixes the relationship rather than the
        spacing: the pill is now positioned relative to the chevron, so it stays 8pt
        from it whatever the row gap becomes later.
      */}
      <View style={styles.rowTrailing}>
        {badge && (
          <View style={[styles.rowBadge, { backgroundColor: `${badge.tone}18` }]}>
            <Text style={[styles.rowBadgeText, { color: badge.tone }]}>{badge.label}</Text>
          </View>
        )}
        {trailing === 'loading' ? (
          <ActivityIndicator size="small" color={colors.mutedForeground} />
        ) : toggle !== undefined ? (
          /*
            Display only: the whole row is the touch target and its onPress flips the setting, so
            the switch must not take the press itself (that would fire the change twice).
          */
          <View pointerEvents="none">
            <Switch
              value={toggle}
              trackColor={{ false: colors.input, true: colors.primary }}
              thumbColor="#FFFFFF"
              ios_backgroundColor={colors.input}
            />
          </View>
        ) : (
          <Feather name={trailing === 'x' ? 'x' : 'chevron-right'} size={16} color={colors.mutedForeground} />
        )}
      </View>
    </TouchableOpacity>
  );
}

const CARD_RADIUS = 16;

const styles = StyleSheet.create({
  flex: { flex: 1 },
  /*
   * 16 on every edge, and 16 at the top rather than 4.
   *
   * The 4 put the posture card almost against the header, so the card's border read as
   * a continuation of the header's bottom rule instead of as the edge of a card, and
   * the whole screen started with no breathing room. Horizontal comes down from 20 to
   * 16 to match the row padding below — a card inset 20 with rows padded 14 has two
   * different left edges within 6pt of each other, which is the kind of near-miss that
   * looks like a mistake rather than a decision.
   */
  content: { paddingHorizontal: 16, paddingTop: 16, gap: 12 },
  posture: { flexDirection: 'row', gap: 12, borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16 },
  postureIcon: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  postureTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  postureText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19, marginTop: 3 },
  sectionTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 8 },
  sectionHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: -6 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: CARD_RADIUS, overflow: 'hidden' },
  list: { marginHorizontal: -16 },
  /*
   * 16pt on all four sides, uniformly, and the same on `sessionRow` below.
   *
   * They were 14/14 here and 14/14 there while the Settings screen used 16/16, so three
   * lists of the same kind of row had two different heights. 16 is the one that matches
   * Settings, and matching is the whole point — these rows are the same control and a
   * customer moving between the two screens should not be able to tell that two people
   * wrote them.
   */
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 16 },
  /** The pill-and-chevron group. 8pt between them, as opposed to the row's 12. */
  rowTrailing: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowIcon: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  rowTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  rowSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 2 },
  rowBadge: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 12 },
  rowBadgeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11 },
  passwordForm: { borderTopWidth: StyleSheet.hairlineWidth, padding: 16, gap: 12 },
  holdNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 16 },
  errorText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  doneRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  doneText: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5, lineHeight: 19 },
  // 16pt, uniform with `row` above. See the note there.
  sessionRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 16 },
  sessionIcon: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  sessionTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  sessionName: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  thisBadge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 10 },
  thisBadgeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 10 },
  sessionMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 2 },
  signOutBtn: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 7 },
  signOutText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, marginTop: 6 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5 },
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
export default function SecurityCenterScreenRoute() {
  return <SecurityCenterScreen key={useScreenInstance('/security')} />;
}
