import React, { useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { ApiError } from '@/lib/api';
import { appAlert } from '@/lib/appDialog';
import { identityApi, type FacialSessionView } from '@/lib/identity';
import {
  blockerMessage,
  classifyIdentityError,
  FACE_CAPTURE_RETURN_URL,
  parseCaptureReturn,
  pollDelays,
  statusCopy,
  TERMINAL_STATUSES,
  enrollmentGate,
  toMobileCaptureUrl,
} from '@/lib/identityLogic';

/**
 * Facial enrollment.
 *
 * Capture is Smile ID's hosted liveness flow in the system browser (expo-web-browser, already in
 * the binary), so this ships over the air with no native build. Every result shown here is the
 * server's decision, which it took from Smile ID directly.
 */

const STATUS_KEY = ['identity-status'] as const;

type Phase = 'idle' | 'capturing' | 'checking' | 'done';

export default function FaceEnrollmentScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const [agreed, setAgreed] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [result, setResult] = useState<FacialSessionView | null>(null);

  const status = useQuery({ queryKey: STATUS_KEY, queryFn: identityApi.status });
  const facial = status.data?.facial;
  const enrolled = facial?.enrollment?.status === 'ENROLLED';
  const gate = enrollmentGate(status.data?.identity);

  async function waitForDecision(sessionId: string, jobId: string | null): Promise<FacialSessionView> {
    let view = await identityApi.complete(sessionId, jobId);
    for (const delay of pollDelays()) {
      if (TERMINAL_STATUSES.has(view.status)) break;
      await new Promise((r) => setTimeout(r, delay));
      view = await identityApi.session(sessionId);
    }
    return view;
  }

  async function start() {
    try {
      setPhase('capturing');
      const opened = await identityApi.startEnrollment();
      const WebBrowser = await import('expo-web-browser');
      const outcome = await WebBrowser.openAuthSessionAsync(toMobileCaptureUrl(opened.captureUrl), FACE_CAPTURE_RETURN_URL);
      const back = parseCaptureReturn(outcome.type === 'success' ? outcome.url : null);
      if (back.cancelled && !back.jobId) {
        setPhase('idle');
        return;
      }
      setPhase('checking');
      const view = await waitForDecision(opened.sessionId, back.jobId);
      setResult(view);
      setPhase('done');
      qc.invalidateQueries({ queryKey: STATUS_KEY });
    } catch (err) {
      setPhase('idle');
      const code = err instanceof ApiError ? err.code : null;
      appAlert('Face enrollment', blockerMessage(classifyIdentityError(code)));
    }
  }

  async function withdraw() {
    appAlert(
      'Remove face enrollment?',
      'This withdraws your biometric consent and deletes your face enrollment. You can enroll again later.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: async () => {
            try {
              await identityApi.withdrawConsent();
              qc.invalidateQueries({ queryKey: STATUS_KEY });
              setResult(null);
            } catch {
              appAlert('Face enrollment', 'Could not remove it. Please try again.');
            }
          },
        },
      ],
    );
  }

  const copy = result ? statusCopy(result.status) : null;

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <ScreenHeader title="Face enrollment" onBack={() => router.back()} />
      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: bottomPad + 24, gap: 16 }}>
        {status.isLoading ? (
          <ActivityIndicator />
        ) : !facial?.available ? (
          <Text style={[styles.body, { color: colors.mutedForeground }]}>{blockerMessage('unavailable')}</Text>
        ) : !enrolled && !gate.canEnroll && phase !== 'done' ? (
          <View style={{ gap: 12 }}>
            <Text style={[styles.body, { color: colors.mutedForeground }]}>{gate.message}</Text>
            {gate.action === 'kyc' && <Button title="Go to verification" onPress={() => router.push('/kyc')} />}
          </View>
        ) : enrolled && phase !== 'done' ? (
          <View style={{ gap: 12 }}>
            <Feather name="check-circle" size={32} color={colors.success ?? colors.primary} />
            <Text style={[styles.title, { color: colors.foreground }]}>Your face is enrolled</Text>
            <Text style={[styles.body, { color: colors.mutedForeground }]}>
              PulsePay can use a quick selfie check to confirm it is you, for example when you recover your account.
            </Text>
            <Button title="Remove face enrollment" variant="outline" onPress={withdraw} />
          </View>
        ) : phase === 'done' && copy ? (
          <View style={{ gap: 12 }}>
            <Text style={[styles.title, { color: colors.foreground }]}>{copy.title}</Text>
            <Text style={[styles.body, { color: colors.mutedForeground }]}>{copy.body}</Text>
            {result?.environment === 'SIMULATED' && (
              <Text style={[styles.note, { color: colors.mutedForeground }]}>Simulated environment — not a real biometric check.</Text>
            )}
            {!copy.ok && <Button title="Try again" onPress={() => { setResult(null); setPhase('idle'); }} />}
            {copy.ok && <Button title="Done" onPress={() => router.back()} />}
          </View>
        ) : (
          <View style={{ gap: 14 }}>
            <Text style={[styles.title, { color: colors.foreground }]}>Link your face to your verified identity</Text>
            <Text style={[styles.body, { color: colors.mutedForeground }]}>
              You'll take a short live selfie. Our verification partner, Smile ID, checks that it is a live person —
              not a photo or a video — and keeps an encrypted reference image so we can confirm it's you later.
              PulsePay does not store your photo.
            </Text>
            <Text style={[styles.body, { color: colors.mutedForeground }]}>
              This is optional and used only for PulsePay. You can remove it at any time in Security.
            </Text>
            <TouchableOpacity
              accessibilityRole="checkbox"
              accessibilityState={{ checked: agreed }}
              onPress={() => setAgreed(!agreed)}
              style={styles.consentRow}
            >
              <Feather name={agreed ? 'check-square' : 'square'} size={22} color={colors.primary} />
              <Text style={[styles.body, { color: colors.foreground, flex: 1 }]}>
                I agree to PulsePay and Smile ID processing my facial biometric data for identity verification, as
                described in the Privacy Policy.
              </Text>
            </TouchableOpacity>
            {phase === 'checking' ? (
              <View style={{ alignItems: 'center', gap: 8 }}>
                <ActivityIndicator />
                <Text style={[styles.body, { color: colors.mutedForeground }]}>Checking…</Text>
              </View>
            ) : (
              <Button title="Start" disabled={!agreed || phase !== 'idle'} loading={phase === 'capturing'} onPress={start} />
            )}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 20, fontWeight: '600' },
  body: { fontSize: 15, lineHeight: 22 },
  note: { fontSize: 13 },
  consentRow: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
});
