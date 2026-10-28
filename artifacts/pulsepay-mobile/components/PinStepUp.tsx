import React from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { needsPinSetup } from '@/lib/pinSetupGate';
import { Button } from '@/components/Button';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { SHEET_BOTTOM_BREATHING_ROOM } from '@/lib/layout';
import { usePinDigits } from '@/hooks/usePinDigits';
import { PinKeypad, PinPromptHeader } from '@/components/PinKeypad';
import { ProcessingOverlay } from '@/components/ProcessingOverlay';
import { useTxnBiometricStepUp, type TxnBiometricScope } from '@/hooks/useTxnBiometricStepUp';

const DEFAULT_PIN_TITLE = 'Confirm with your transaction PIN';

interface PinStepUpProps {
  title?: string;
  summary: string;
  onComplete: (pin: string) => void;
  error?: string;
  loading?: boolean;
  attemptsLeft?: number | null;
  note?: string;
  footer?: string;
  biometricScope?: TxnBiometricScope;
  onBiometricAuthorized?: (nonce: string) => void;
  sheetContext?: 'payment' | 'gate';
  onBack?: () => void;
  belowKeypad?: React.ReactNode;
}

/**
 * A PIN is requested only after the customer chooses a transaction. If this is their first one,
 * replace the keypad with the one-time setup handoff rather than forcing setup during registration.
 */
export function PinStepUp(props: PinStepUpProps) {
  const { user } = useAuth();
  const colors = useColors();
  const { tabBarClearance, bottomPad } = useScreenLayout();

  if (!needsPinSetup(user)) return <ReadyPinStepUp {...props} />;

  const sheetBottomInset =
    props.sheetContext === 'gate' ? tabBarClearance : bottomPad + SHEET_BOTTOM_BREATHING_ROOM;

  return (
    <View style={styles.sheetFill}>
      <View style={styles.sheetSpacer} />
      <View
        style={[
          styles.sheetPanel,
          {
            backgroundColor: colors.background,
            borderColor: colors.border,
            paddingBottom: sheetBottomInset,
          },
        ]}
      >
        <View style={[styles.grabber, { backgroundColor: colors.border }]} />
        <View style={styles.setupPrompt}>
          <View style={[styles.setupIcon, { backgroundColor: `${colors.primary}18` }]}>
            <Feather name="lock" size={22} color={colors.primary} />
          </View>
          <Text style={[styles.setupTitle, { color: colors.foreground }]}>
            {user?.pinResetRequired ? 'Reset your transaction PIN' : 'Create your transaction PIN'}
          </Text>
          <Text style={[styles.setupBody, { color: colors.mutedForeground }]}>
            {user?.pinResetRequired
              ? 'Your PIN must be reset before this transaction can continue.'
              : 'Before your first transaction, create a 4-digit PIN to authorise payments and protect money leaving your account.'}
          </Text>
          <Button
            title={user?.pinResetRequired ? 'Reset transaction PIN' : 'Create transaction PIN'}
            onPress={() =>
              router.push({
                pathname: '/(auth)/pin-setup',
                params: { returnToTransaction: '1' },
              })
            }
            size="lg"
          />
          {props.onBack ? (
            <Button title="Not now" variant="ghost" onPress={props.onBack} />
          ) : null}
        </View>
      </View>
    </View>
  );
}

function ReadyPinStepUp({
  title = DEFAULT_PIN_TITLE,
  summary,
  onComplete,
  error,
  loading,
  attemptsLeft,
  note,
  footer,
  biometricScope,
  onBiometricAuthorized,
  sheetContext = 'payment',
  onBack,
  belowKeypad,
}: PinStepUpProps) {
  const colors = useColors();
  const { tabBarClearance, bottomPad } = useScreenLayout();

  const { pin, setPin } = usePinDigits({ busy: loading, error });

  const biometricEnabled = !!biometricScope && !!onBiometricAuthorized;
  const biometric = useTxnBiometricStepUp(
    biometricScope ?? 'transfer',
    title !== 'Confirm with your transaction PIN' ? title : summary,
    onBiometricAuthorized,
    { enabled: biometricEnabled },
  );

  const showRetry = biometricEnabled && biometric.state === 'failed';

  const reason = (
    <>
      {}
      <PinPromptHeader onBack={onBack} testID="stepup-pin-back" />

      {}
      <View style={styles.reason}>
        {}
        <View style={{ flex: 1, minWidth: 0 }}>
          {}
          {title !== DEFAULT_PIN_TITLE ? (
            <Text style={[styles.reasonTitle, { color: colors.foreground }]}>{title}</Text>
          ) : null}
          <Text style={[styles.reasonBody, { color: colors.mutedForeground }]}>{summary}</Text>
          {note ? (
            <Text style={[styles.reasonNote, { color: colors.mutedForeground }]}>{note}</Text>
          ) : null}
        </View>
      </View>
    </>
  );

  const biometricRow = (
    <>
      {}
      {biometricScope && biometric.state === 'checking' ? (
        <View style={styles.biometricRow}>
          <ActivityIndicator size="small" color={colors.mutedForeground} />
          <Text style={[styles.biometricText, { color: colors.mutedForeground }]}>Checking Face ID…</Text>
        </View>
      ) : biometricScope && biometric.state === 'prompting' ? (
        <View style={styles.biometricRow}>
          <ActivityIndicator size="small" color={colors.primary} />
          <Text style={[styles.biometricText, { color: colors.foreground }]}>
            Confirm with {biometric.label}…
          </Text>
        </View>
      ) : showRetry ? (
        <TouchableOpacity
          style={[styles.biometricRetry, { borderColor: colors.border, backgroundColor: colors.card }]}
          onPress={biometric.retry}
          accessibilityRole="button"
        >
          <Feather name="smartphone" size={15} color={colors.primary} />
          <Text style={[styles.biometricRetryText, { color: colors.primary }]}>
            Try {biometric.label} again, or enter your PIN below
          </Text>
        </TouchableOpacity>
      ) : null}
    </>
  );

  const body = (
    <>
      {}
      <PinKeypad
        value={pin}
        onChange={setPin}
        onComplete={onComplete}
        disabled={!!loading}
        error={error}
        testIDPrefix="stepup-pin"
      />

      {}
      <ProcessingOverlay visible={!!loading} summary={summary} />

      {}
      {typeof attemptsLeft === 'number' && attemptsLeft > 0 ? (
        attemptsLeft === 1 ? (
          <View
            style={[
              styles.lastAttempt,
              { backgroundColor: `${colors.destructive}14`, borderColor: `${colors.destructive}3D` },
            ]}
          >
            <Feather name="alert-triangle" size={15} color={colors.destructive} />
            <Text style={[styles.lastAttemptText, { color: colors.destructive }]}>
              This is your last attempt. One more incorrect PIN pauses transfers, card funding
              and withdrawals for 24 hours. Use “Forgot PIN” instead if you are unsure.
            </Text>
          </View>
        ) : (
          <Text style={[styles.attempts, { color: colors.mutedForeground }]}>
            {attemptsLeft} attempts remaining before money-out is paused for 24 hours.
          </Text>
        )
      ) : null}

      {}
      {footer ? (
        <Text style={[styles.footer, { color: colors.mutedForeground }]}>{footer}</Text>
      ) : null}
    </>
  );

  const sheetBottomInset =
    sheetContext === 'gate' ? tabBarClearance : bottomPad + SHEET_BOTTOM_BREATHING_ROOM;

  return (
    <View style={styles.sheetFill}>
        {}
        {}
        <View style={styles.sheetSpacer} />
        <View
          style={[
            styles.sheetPanel,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
              paddingBottom: sheetBottomInset,
            },
          ]}
        >
        <View style={[styles.grabber, { backgroundColor: colors.border }]} />
        {}
        <ScrollView
          style={styles.sheetCopy}
          contentContainerStyle={styles.sheetCopyContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {reason}
          {biometricRow}
        </ScrollView>
        {body}
        {}
        {belowKeypad}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  sheetFill: { flex: 1 },
  sheetSpacer: { flexGrow: 1, flexShrink: 1, flexBasis: 0, alignItems: 'center', justifyContent: 'center' },
  sheetPanel: {
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    paddingHorizontal: 20,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 18,
    flexShrink: 1,
  },
  setupPrompt: { gap: 14, paddingTop: 4 },
  setupIcon: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
  },
  setupTitle: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 20,
    textAlign: 'center',
  },
  setupBody: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: 'center',
  },
  sheetCopy: { flexGrow: 0, flexShrink: 0, maxHeight: 140 },
  sheetCopyContent: { gap: 18, width: '100%' },
  grabber: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, marginBottom: 10 },
  biometricRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    marginTop: -6,
  },
  biometricText: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13,
  },
  biometricRetry: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: -6,
  },
  biometricRetryText: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 12.5,
  },
  reason: { flexDirection: 'row', marginTop: 2 },
  reasonTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5, marginBottom: 3 },
  reasonBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
  reasonNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17, marginTop: 6 },
  attempts: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12,
    textAlign: 'center',
    marginTop: -6,
  },
  lastAttempt: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: -6,
  },
  lastAttemptText: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 12.5,
    lineHeight: 18,
    flex: 1,
  },
  footer: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 11.5,
    textAlign: 'center',
    lineHeight: 17,
  },
});
