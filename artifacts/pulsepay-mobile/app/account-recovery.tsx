import React, { useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { SelfieCapture } from '@/components/SelfieCapture';
import { useAuth } from '@/context/AuthContext';
import { toUserMessage } from '@/lib/errors';
import { PROTECTION_KEY, securityApi, type RecoveryView } from '@/lib/securityProtection';
import { FACE_CAPTURE_RETURN_URL, parseCaptureReturn, pollDelays, toMobileCaptureUrl } from '@/lib/identityLogic';
import { useSecureScreen } from '@/lib/secureScreen';

/**
 * Recover an account from emergency lock: the emailed code, the account password, then a selfie
 * checked against the photo on the customer's BVN/NIN record. Each step is checked by the server,
 * which alone lifts the lock. A support-assisted recovery uses the same steps, then waits for staff.
 */
export default function AccountRecoveryScreen() {
  useSecureScreen('recovery');
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { refreshUser } = useAuth();
  const qc = useQueryClient();

  const [recovery, setRecovery] = useState<RecoveryView | null>(null);
  const [emailMasked, setEmailMasked] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [selfie, setSelfie] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(true);
  const [error, setError] = useState('');
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const res = await securityApi.startRecovery();
        setRecovery(res.recovery);
        if (res.emailMasked) setEmailMasked(res.emailMasked);
      } catch (e) {
        setError(toUserMessage(e, 'generic'));
      } finally {
        setStarting(false);
      }
    })();
  }, []);

  const run = async (fn: () => Promise<{ recovery: RecoveryView }>) => {
    setError('');
    setBusy(true);
    try {
      const res = await fn();
      setRecovery(res.recovery);
    } catch (e) {
      setError(toUserMessage(e, 'auth'));
    } finally {
      setBusy(false);
    }
  };

  /*
   * Live selfie (liveness) check: the provider's hosted capture in the system browser, then the
   * server settles the result with the provider and spends the one-time proof for this request.
   */
  const livenessCheck = async () => {
    if (!recovery) return;
    setError('');
    setBusy(true);
    try {
      const opened = await securityApi.faceStart(recovery.id);
      const WebBrowser = await import('expo-web-browser');
      let back: { cancelled: boolean; jobId: string | null };
      if (opened.provider === 'bytid') {
        // The provider's hosted check runs in the browser; it returns to a PulsePay page that says
        // to close it. The server then reads the result from the provider itself.
        await WebBrowser.openBrowserAsync(opened.captureUrl);
        back = { cancelled: false, jobId: null };
      } else {
        const outcome = await WebBrowser.openAuthSessionAsync(toMobileCaptureUrl(opened.captureUrl), FACE_CAPTURE_RETURN_URL);
        back = parseCaptureReturn(outcome.type === 'success' ? outcome.url : null);
        if (back.cancelled && !back.jobId) return;
      }
      let res = await securityApi.faceConfirm(recovery.id, opened.sessionId, back.jobId);
      for (const delay of pollDelays()) {
        if (res.recovery) break;
        await new Promise((r) => setTimeout(r, delay));
        res = await securityApi.faceConfirm(recovery.id, opened.sessionId, back.jobId);
      }
      if (res.recovery) setRecovery(res.recovery);
      else setError('We are still checking your selfie. Please try again in a moment.');
    } catch (e) {
      setError(toUserMessage(e, 'auth'));
    } finally {
      setBusy(false);
    }
  };

  const complete = async () => {
    if (!recovery) return;
    setError('');
    setBusy(true);
    try {
      const res = await securityApi.complete(recovery.id);
      await qc.invalidateQueries({ queryKey: PROTECTION_KEY });
      await refreshUser().catch(() => {});
      setDone(res.message);
    } catch (e) {
      setError(toUserMessage(e, 'generic'));
    } finally {
      setBusy(false);
    }
  };

  const step = recovery?.nextStep;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Recover account" />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {starting ? <ActivityIndicator color={colors.primary} style={{ marginTop: 24 }} /> : null}

        {done ? (
          <>
            <Feather name="check-circle" size={40} color={colors.success} />
            <Text style={[styles.lede, { color: colors.foreground }]}>{done}</Text>
          </>
        ) : recovery ? (
          <>
            <Steps recovery={recovery} colors={colors} />
            {step === 'EMAIL' ? (
              <>
                <Text style={[styles.lede, { color: colors.foreground }]}>
                  Enter the 6-digit code we sent to {emailMasked || 'your email'}.
                </Text>
                <Field value={code} onChange={(t) => setCode(t.replace(/\D/g, '').slice(0, 6))} numeric testID="recovery-code" />
                <TouchableOpacity
                  onPress={() => void securityApi.resendEmail(recovery.id).then((r) => setEmailMasked(r.emailMasked)).catch((e) => setError(toUserMessage(e, 'generic')))}
                >
                  <Text style={[styles.link, { color: colors.primary }]}>Resend code</Text>
                </TouchableOpacity>
              </>
            ) : null}
            {step === 'PASSWORD' ? (
              <>
                <Text style={[styles.lede, { color: colors.foreground }]}>Enter your account password.</Text>
                <Field value={password} onChange={setPassword} secure testID="recovery-password" />
              </>
            ) : null}
            {step === 'FACE' ? (
              recovery.faceCheckMethod === 'LIVENESS' ? (
                <Text style={[styles.lede, { color: colors.foreground }]}>
                  {recovery.faceCheckProvider === 'bytid'
                    ? 'Take a short live selfie. We check it is a live person, not a photo, and compare it with the photo on your BVN or NIN record.'
                    : 'Take a short live selfie. We compare it with the face you enrolled in Security, and check it is a live person, not a photo.'}
                </Text>
              ) : recovery.faceCheckAvailable ? (
                <SelfieCapture
                  value={selfie}
                  onCapture={(b64) => { setSelfie(b64); setError(''); }}
                  onClear={() => setSelfie(null)}
                  label="Take a selfie"
                  hint="We compare it with the photo on your BVN or NIN record. Face the camera in even light."
                />
              ) : (
                <Text style={[styles.lede, { color: colors.foreground }]}>
                  We can't check your face for this account in the app. Contact PulsePay support to finish recovery with an identity check.
                </Text>
              )
            ) : null}
            {step === 'AWAITING_SUPPORT' ? (
              <Text style={[styles.lede, { color: colors.foreground }]}>
                Your checks are done. PulsePay support will review them and unlock your account. You don't need to do anything else.
              </Text>
            ) : null}
            {step === 'READY' ? (
              <Text style={[styles.lede, { color: colors.foreground }]}>
                Your identity is confirmed. Unlock your account now. You'll then set a new transaction PIN.
              </Text>
            ) : null}
          </>
        ) : null}

        {error ? <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text> : null}
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: bottomPad + 16 }]}>
        {done ? (
          <Button title="Set new transaction PIN" onPress={() => router.replace('/(auth)/pin-setup')} size="lg" testID="recovery-set-pin" />
        ) : recovery && step === 'EMAIL' ? (
          <Button title="Next" onPress={() => void run(() => securityApi.verifyEmail(recovery.id, code))} disabled={busy || code.length !== 6} loading={busy} size="lg" />
        ) : recovery && step === 'PASSWORD' ? (
          <Button title="Next" onPress={() => void run(() => securityApi.verifyPassword(recovery.id, password))} disabled={busy || !password} loading={busy} size="lg" />
        ) : recovery && step === 'FACE' && recovery.faceCheckMethod === 'LIVENESS' ? (
          <Button title="Take a live selfie" onPress={() => void livenessCheck()} disabled={busy} loading={busy} size="lg" testID="recovery-liveness" />
        ) : recovery && step === 'FACE' && recovery.faceCheckAvailable ? (
          <Button title="Check my selfie" onPress={() => selfie && void run(() => securityApi.verifyFace(recovery.id, selfie))} disabled={busy || !selfie} loading={busy} size="lg" />
        ) : recovery && step === 'READY' ? (
          <Button title="Unlock my account" onPress={() => void complete()} disabled={busy} loading={busy} size="lg" testID="recovery-complete" />
        ) : (
          <Button title="Contact support" variant="outline" onPress={() => router.push('/support')} size="lg" />
        )}
      </View>
    </View>
  );
}

function Steps({ recovery, colors }: { recovery: RecoveryView; colors: ReturnType<typeof useColors> }) {
  const items: Array<[string, boolean]> = [
    ['Email code', recovery.emailVerified],
    ['Password', recovery.passwordVerified],
    ['Selfie', recovery.faceVerified],
  ];
  return (
    <View style={styles.steps}>
      {items.map(([label, ok]) => (
        <View key={label} style={styles.stepItem}>
          <Feather name={ok ? 'check-circle' : 'circle'} size={16} color={ok ? colors.success : colors.mutedForeground} />
          <Text style={[styles.stepText, { color: colors.foreground }]}>{label}</Text>
        </View>
      ))}
    </View>
  );
}

function Field({ value, onChange, numeric, secure, testID }: { value: string; onChange: (v: string) => void; numeric?: boolean; secure?: boolean; testID: string }) {
  const colors = useColors();
  return (
    <View style={[styles.inputWrap, { backgroundColor: colors.card }]}>
      <TextInput
        value={value}
        onChangeText={onChange}
        keyboardType={numeric ? 'number-pad' : 'default'}
        secureTextEntry={secure}
        autoCapitalize="none"
        style={[styles.input, { color: colors.foreground }]}
        testID={testID}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 12, gap: 16 },
  lede: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 16, lineHeight: 23 },
  steps: { flexDirection: 'row', gap: 16 },
  stepItem: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  stepText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  inputWrap: { flexDirection: 'row', alignItems: 'center', borderRadius: 8, paddingHorizontal: 16, height: 56 },
  input: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  link: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, textAlign: 'center' },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  footer: { paddingHorizontal: 20, paddingTop: 8 },
});
