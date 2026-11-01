import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/Button';
import { useSuppressAppLock } from '@/hooks/useSuppressAppLock';
import { apiFetch } from '@/lib/api';
import { pollDelays } from '@/lib/identityLogic';
import { clearLockedSignIn, readLockedFaceReply, takeLockedSignIn, holdLockedSignIn } from '@/lib/lockedSignIn';
import { toUserMessage } from '@/lib/errors';
import {
  CBN_REACTIVATION_DAILY_LIMIT_LABEL,
  CBN_REACTIVATION_HOURS,
} from '@workspace/nigeria';

async function post(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await apiFetch(path, { method: 'POST', body: '{}', skipAuthRefresh: true, skipIdentityCheck: true });
  let body: Record<string, unknown> = {};
  try { body = await r.json(); } catch {}
  return { status: r.status, body };
}

/**
 * Emergency Lock, unlocked from the login screen (any phone). The password was just accepted; a
 * live selfie compared with the photo on the customer's verified BVN/NIN record lifts the lock, and
 * the app then finishes signing them in. Nothing else unlocks it.
 */
export default function UnlockFaceScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { login } = useAuth();
  const params = useLocalSearchParams<{ attemptsLeft?: string }>();
  useSuppressAppLock();

  const [attemptsLeft, setAttemptsLeft] = useState(Number(params.attemptsLeft ?? 3) || 3);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  useEffect(() => () => { if (!done) clearLockedSignIn(); }, [done]);

  const backToLogin = (message?: string) => {
    clearLockedSignIn();
    router.replace(message ? { pathname: '/(auth)/login', params: { notice: message } } : '/(auth)/login');
  };

  const run = async () => {
    setError('');
    setBusy(true);
    try {
      const start = await post('/api/auth/locked/face/start');
      if (start.status !== 201 || typeof start.body.captureUrl !== 'string') {
        const out = readLockedFaceReply(start.status, start.body);
        if (out.kind === 'sign_in_again') { backToLogin(out.message); return; }
        setError(typeof start.body.message === 'string' ? start.body.message : 'The selfie check is unavailable right now. Please try again shortly.');
        return;
      }
      const WebBrowser = await import('expo-web-browser');
      await WebBrowser.openBrowserAsync(start.body.captureUrl);

      let reply = await post('/api/auth/locked/face/confirm');
      for (const delay of pollDelays()) {
        if (reply.status !== 202) break;
        await new Promise((r) => setTimeout(r, delay));
        reply = await post('/api/auth/locked/face/confirm');
      }
      const out = readLockedFaceReply(reply.status, reply.body);
      if (out.kind === 'pending') { setError("We didn't get a result. Tap the button to try the selfie again."); return; }
      if (out.kind === 'sign_in_again') { backToLogin(out.message); return; }
      if (out.kind === 'unavailable') { setError(out.message); return; }
      if (out.kind === 'failed') {
        setAttemptsLeft(out.attemptsLeft);
        if (out.final) { backToLogin(out.message); return; }
        setError(out.message);
        return;
      }
      // Unlocked: finish the sign-in with the details they already entered, on this phone.
      const creds = takeLockedSignIn();
      if (!creds) { backToLogin('Your account is unlocked. Sign in to continue.'); return; }
      setDone(true);
      const result = await login(creds.email, creds.password);
      if (result.type === 'success') {
        router.replace('/(tabs)');
        return;
      }
      if (result.type === 'lock_face_required') {
        holdLockedSignIn(creds.email, creds.password);
        setDone(false);
        setError('We could not finish signing you in. Try the selfie again.');
        return;
      }
      backToLogin('Your account is unlocked. Sign in to continue.');
    } catch (e) {
      setError(toUserMessage(e, 'auth'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.container, { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 32 }]}>
        <TouchableOpacity onPress={() => backToLogin()} style={styles.back} accessibilityLabel="Back to sign in">
          <Feather name="arrow-left" size={22} color={colors.foreground} />
        </TouchableOpacity>

        <View style={styles.header}>
          <View style={[styles.iconWrap, { backgroundColor: `${colors.primary}18` }]}>
            <Feather name="lock" size={32} color={colors.primary} />
          </View>
          <Text style={[styles.title, { color: colors.foreground }]}>Your account is locked</Text>
          <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
            Take a quick live selfie. We compare it with the photo on your BVN/NIN record, then unlock your account and sign
            you in.
          </Text>
        </View>

        <View style={[styles.noticeBox, { backgroundColor: colors.muted, borderColor: colors.border, borderRadius: colors.radius }]}>
          <Text style={[styles.noticeBody, { color: colors.mutedForeground }]}>
            Use good light and face the camera. {attemptsLeft} {attemptsLeft === 1 ? 'try' : 'tries'} left for this sign-in.
            {'\n'}After unlocking, this phone becomes your PulsePay device: a {CBN_REACTIVATION_DAILY_LIMIT_LABEL} limit applies for{' '}
            {CBN_REACTIVATION_HOURS} hours, and you'll set a new transaction PIN.
          </Text>
        </View>

        {error ? (
          <View style={[styles.errorBox, { backgroundColor: `${colors.destructive}15`, borderRadius: colors.radius }]}>
            <Feather name="alert-circle" size={14} color={colors.destructive} />
            <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text>
          </View>
        ) : null}

        <Button title="Start face check" onPress={() => void run()} loading={busy} disabled={busy} size="lg" testID="unlock-face-start" />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { flex: 1, paddingHorizontal: 24, gap: 20 },
  back: { width: 40, height: 40, justifyContent: 'center' },
  header: { alignItems: 'center', gap: 12 },
  iconWrap: { width: 72, height: 72, borderRadius: 36, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 22, textAlign: 'center' },
  subtitle: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15, lineHeight: 22, textAlign: 'center' },
  noticeBox: { padding: 14, borderWidth: 1 },
  noticeBody: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5, lineHeight: 20 },
  errorBox: { flexDirection: 'row', gap: 8, padding: 12, alignItems: 'flex-start' },
  errorText: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5, lineHeight: 19 },
});
