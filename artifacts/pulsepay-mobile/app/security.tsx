import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { PinSheet } from '@/components/PinSheet';
import { api, ApiError } from '@/lib/api';
import { formatRelativeTime } from '@/lib/time';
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

const SESSIONS_KEY = ['sessions'] as const;

export default function SecurityCenterScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user, biometricEnabled, enableBiometric, disableBiometric } = useAuth();
  const qc = useQueryClient();

  const [showPassword, setShowPassword] = useState(false);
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
      Alert.alert(
        `${txnBioLabel} unavailable`,
        'Set up Face ID or a fingerprint in your device settings first, then try again.',
      );
      return;
    }
    if (!hasPin) {
      Alert.alert(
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
      Alert.alert(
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
    setBiometricBusy(true);
    try {
      if (value) {
        const availability = await enableBiometric();
        if (!availability.available) {
          Alert.alert(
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
        {/* Posture */}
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

        {/* Sign-in & authorisation */}
        <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Sign-in & authorisation</Text>
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          {/*
            Named "Transaction PIN", and it says what it does NOT cover.

            PulsePay has two four-digit PINs. This one authorises money leaving the
            wallet. A separate CARD PIN, set per card under Cards → Card Settings,
            authorises payments made with the card at an ATM, a POS terminal or
            online. Calling this one "Transfer PIN" with no mention of the other
            left a customer with two identical-looking secrets and nothing telling
            them which was which — and typing the wrong one into a card-PIN prompt
            means handing the secret that moves your money to every terminal you
            ever tap.
          */}
          <Row
            icon="key"
            title="Transaction PIN"
            subtitle={
              hasPin
                ? 'Authorises transfers and card funding. Not your card PIN.'
                : 'Required to authorise every payment. Separate from your card PIN.'
            }
            badge={hasPin ? { label: 'Set', tone: colors.success } : { label: 'Not set', tone: colors.warning }}
            /*
             * `mode=change` when a PIN already exists.
             *
             * `pin-setup` supports a `'current'` step that asks for the existing PIN
             * first, but NO call site ever passed the parameter — so `isChange` was
             * always false. A customer changing their PIN therefore chose a new one,
             * confirmed it, watched the request fail with OLD_PIN_REQUIRED, and was
             * only then bounced to the step asking for their current PIN. The
             * recovery branch works, but it costs a wasted round trip and shows an
             * error for something the customer did nothing wrong in.
             *
             * Now that `hasPin` reads the server's flag rather than a hash the server
             * strips, this condition is finally able to be true.
             */
            onPress={() =>
              router.push(hasPin ? '/(auth)/pin-setup?mode=change' : '/(auth)/pin-setup')
            }
            colors={colors}
          />
          <Row
            icon="credit-card"
            title="Card PIN"
            subtitle="Set per card, for ATM, POS and online card payments"
            onPress={() => router.push('/(tabs)/cards')}
            colors={colors}
          />
          <Row
            icon="lock"
            title="Password"
            subtitle="Change the password you sign in with"
            onPress={() => setShowPassword((v) => !v)}
            trailing={showPassword ? 'x' : 'chevron-right'}
            colors={colors}
          />
          {showPassword && <ChangePasswordForm colors={colors} onDone={() => setShowPassword(false)} />}
          <Row
            icon="unlock"
            title="Biometric login"
            subtitle="Face ID or fingerprint to unlock the app"
            badge={biometricEnabled ? { label: 'On', tone: colors.success } : undefined}
            trailing={biometricBusy ? 'loading' : undefined}
            onPress={() => toggleBiometric(!biometricEnabled)}
            colors={colors}
          />
          {/*
            A separate row from "Biometric login" above, on purpose. That one
            unlocks the app over a session that already exists. This one is a
            shortcut to the TRANSACTION PIN — it can approve transfers, card
            funding, card reveal and card termination. Conflating them in copy
            would understate what this one actually authorises.
          */}
          <Row
            icon="smartphone"
            title={`${txnBioLabel.charAt(0).toUpperCase()}${txnBioLabel.slice(1)} for payments`}
            subtitle={
              !txnBioAvailable
                ? 'Set up Face ID or a fingerprint in your device settings to use this'
                : txnBioEnrolledHere
                  ? 'Approves transfers, card funding, reveal & termination'
                  : 'Skip typing your transaction PIN on this device'
            }
            badge={txnBioEnrolledHere ? { label: 'On', tone: colors.success } : undefined}
            trailing={txnBioBusy ? 'loading' : undefined}
            onPress={() => toggleTxnBiometric(!txnBioEnrolledHere)}
            colors={colors}
            last
          />

          {/*
            Why it is off, when the device could do it.

            Changing the transaction PIN, resetting it, changing the password or changing the
            phone number all apply a transfer hold, and a transfer hold deliberately revokes
            every shortcut to the PIN — this one, biometric login, and any passkey. That is
            correct: a PIN change has to mean "nothing spends from this wallet until somebody
            proves they know the NEW PIN", or a reset would change the PIN out from under the
            real customer while leaving a way to spend that never needed it.

            What was wrong is that it happened in silence. A security setting that switches
            itself off with no explanation reads as the app losing your data — the reported
            symptom was "I set my fingerprint and I don't know why it disappeared" — and the
            natural response is to distrust the toggle rather than re-enable it.

            Shown only when the hardware IS available and the credential is not enrolled, so a
            customer who simply never turned it on is not told about a revocation that never
            happened.
          */}
          {txnBioAvailable && !txnBioEnrolledHere && (
            <View style={[styles.inlineNote, { borderTopColor: colors.border }]}>
              <Feather name="info" size={12} color={colors.mutedForeground} />
              <Text style={[styles.inlineNoteText, { color: colors.mutedForeground }]}>
                Had this on before? Changing your PIN, password or phone number switches it off
                on purpose, so a new PIN always has to be proven once. Turning it back on takes
                a single PIN entry.
              </Text>
            </View>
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
        <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Where you're signed in</Text>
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
                  <View style={[styles.sessionIcon, { backgroundColor: colors.muted }]}>
                    <Feather
                      name={deviceIconName(s.deviceInfo) as keyof typeof Feather.glyphMap}
                      size={16}
                      color={colors.mutedForeground}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <View style={styles.sessionTop}>
                      <Text style={[styles.sessionName, { color: colors.foreground }]} numberOfLines={1}>
                        {deviceName(s.deviceInfo)}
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
                  Alert.alert(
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
  trailing,
  onPress,
  colors,
  last,
}: {
  icon: keyof typeof Feather.glyphMap;
  title: string;
  subtitle: string;
  badge?: { label: string; tone: string };
  trailing?: 'chevron-right' | 'x' | 'loading';
  onPress: () => void;
  colors: ReturnType<typeof useColors>;
  last?: boolean;
}) {
  return (
    <TouchableOpacity
      style={[
        styles.row,
        !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
      ]}
      onPress={onPress}
      accessibilityRole="button"
    >
      <View style={[styles.rowIcon, { backgroundColor: colors.muted }]}>
        <Feather name={icon} size={16} color={colors.mutedForeground} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={[styles.rowTitle, { color: colors.foreground }]}>{title}</Text>
        <Text style={[styles.rowSub, { color: colors.mutedForeground }]}>{subtitle}</Text>
      </View>
      {badge && (
        <View style={[styles.rowBadge, { backgroundColor: `${badge.tone}18` }]}>
          <Text style={[styles.rowBadgeText, { color: badge.tone }]}>{badge.label}</Text>
        </View>
      )}
      {trailing === 'loading' ? (
        <ActivityIndicator size="small" color={colors.mutedForeground} />
      ) : (
        <Feather name={trailing === 'x' ? 'x' : 'chevron-right'} size={16} color={colors.mutedForeground} />
      )}
    </TouchableOpacity>
  );
}

function ChangePasswordForm({ colors, onDone }: { colors: ReturnType<typeof useColors>; onDone: () => void }) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [serverError, setServerError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const validation = validatePasswordChange({ currentPassword, newPassword, confirmPassword });

  const mutation = useMutation({
    mutationFn: () =>
      api.patch<{ message?: string; transferHoldMessage?: string }>('/api/auth/password', {
        currentPassword,
        newPassword,
      }),
    onSuccess: (res) => {
      setServerError(null);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setDone(res?.transferHoldMessage || res?.message || 'Password changed. Other devices were signed out.');
    },
    onError: (e) => setServerError(e instanceof ApiError ? e.message : 'Could not change your password.'),
  });

  if (done) {
    return (
      <View style={[styles.passwordForm, { borderTopColor: colors.border }]}>
        <View style={styles.doneRow}>
          <Feather name="check-circle" size={18} color={colors.success} />
          <Text style={[styles.doneText, { color: colors.foreground }]}>{done}</Text>
        </View>
        <Button title="Done" size="sm" variant="outline" onPress={onDone} style={{ marginTop: 12 }} />
      </View>
    );
  }

  return (
    <View style={[styles.passwordForm, { borderTopColor: colors.border }]}>
      <FormInput
        label="Current password"
        value={currentPassword}
        onChangeText={setCurrentPassword}
        secureTextEntry
        placeholder="Your current password"
      />
      <FormInput
        label="New password"
        value={newPassword}
        onChangeText={setNewPassword}
        secureTextEntry
        placeholder="At least 8 characters"
        error={newPassword.length > 0 ? validation.errors.newPassword : undefined}
      />
      <FormInput
        label="Confirm new password"
        value={confirmPassword}
        onChangeText={setConfirmPassword}
        secureTextEntry
        placeholder="Repeat new password"
        error={confirmPassword.length > 0 ? validation.errors.confirmPassword : undefined}
      />
      {serverError && <Text style={[styles.errorText, { color: colors.destructive }]}>{serverError}</Text>}
      <Text style={[styles.holdNote, { color: colors.mutedForeground }]}>
        Changing your password signs out your other devices and briefly holds transfers as a safety measure.
      </Text>
      <Button
        title="Change password"
        onPress={() => {
          setServerError(null);
          mutation.mutate();
        }}
        loading={mutation.isPending}
        disabled={!validation.valid || mutation.isPending}
        style={{ marginTop: 4 }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 4, gap: 12 },
  posture: { flexDirection: 'row', gap: 12, borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16 },
  postureIcon: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  postureTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  postureText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19, marginTop: 3 },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15, marginTop: 8 },
  sectionHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: -6 },
  inlineNote: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 7,
    paddingHorizontal: 16,
    paddingTop: 11,
    paddingBottom: 13,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  inlineNoteText: {
    flex: 1,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 11.5,
    lineHeight: 16.5,
  },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 14 },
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
  sessionRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 14 },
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
