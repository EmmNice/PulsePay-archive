import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import { Banner, ErrorState, LoadingState } from '@/components/StateViews';
import { SelfieCapture } from '@/components/SelfieCapture';
import { toUserMessage } from '@/lib/errors';
import { classifyFacialFailure, facialApi } from '@/lib/facial';

/**
 * Facial verification to clear a locked account.
 *
 * The server sets `requiresFacialVerification` when it wants proof of the person,
 * not just the password — after a suspicious sign-in pattern, for instance. This
 * screen is how a customer clears it on Android; previously there was no way to,
 * so an affected customer was simply stuck.
 *
 * Two things this screen deliberately does NOT do:
 *
 *  • It does not sign the customer in. The endpoint clears the flag and nothing
 *    else — no session, no tier, no lifted transfer hold. Treating a face match as
 *    an authentication would mean a photograph could stand in for a password.
 *  • It does not offer a retry after a block. The remedy differs: a failure means
 *    try again in better light, a block means the attempt budget is spent, and
 *    offering "try again" there just wastes the customer's time on something that
 *    cannot succeed until the window passes.
 */
export default function FacialUnlockScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ userId?: string; email?: string }>();
  const userId = params.userId ?? '';

  const [selfie, setSelfie] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState(false);
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);

  const statusQ = useQuery({
    queryKey: ['facial-status', userId],
    queryFn: () => facialApi.status(userId),
    enabled: !!userId,
  });

  const submit = async () => {
    if (!selfie) return;
    setSubmitting(true);
    setError(null);
    try {
      await facialApi.verify(userId, selfie);
      // The flag is cleared, but the customer still has to sign in — the endpoint
      // issues no session.
      router.replace({
        pathname: '/(auth)/login',
        params: { verified: '1', email: params.email ?? '' },
      });
    } catch (err) {
      const { failure, attemptsLeft: left, blockedUntil } = classifyFacialFailure(
        err as never,
      );

      switch (failure) {
        case 'blocked':
          setBlocked(true);
          setError(
            blockedUntil
              ? `Too many attempts. Try again after ${new Date(blockedUntil).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' })}, or reset your password instead.`
              : 'Too many attempts. Reset your password instead.',
          );
          break;
        case 'not-required':
          // Nothing to clear; do not make them do work for no reason.
          router.replace('/(auth)/login');
          return;
        case 'failed':
          setAttemptsLeft(left ?? null);
          setSelfie(null);
          setError(
            left && left > 0
              ? `We could not match that photo. ${left} ${left === 1 ? 'try' : 'tries'} left — find good, even light and look straight at the camera.`
              : 'We could not match that photo. Find good, even light and look straight at the camera.',
          );
          break;
        default:
          setSelfie(null);
          setError(toUserMessage(err, 'auth'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!userId) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ErrorState
          message="We could not tell which account to verify. Please sign in again."
          onRetry={() => router.replace('/(auth)/login')}
          retryLabel="Back to sign in"
        />
      </View>
    );
  }

  if (statusQ.isLoading) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <LoadingState label="Checking your options…" />
      </View>
    );
  }

  const status = statusQ.data;
  const canUseFacial = status?.available === true && status?.eligible === true;

  return (
    <View
      style={[
        styles.flex,
        {
          backgroundColor: colors.background,
          paddingTop: insets.top + 40,
          paddingBottom: insets.bottom + 24,
        },
      ]}
    >
      <View style={styles.body}>
        <View style={[styles.badge, { backgroundColor: `${colors.primary}18` }]}>
          <Feather name="user-check" size={30} color={colors.primary} />
        </View>

        <Text style={[styles.title, { color: colors.foreground }]}>
          Confirm it is you
        </Text>
        <Text style={[styles.message, { color: colors.mutedForeground }]}>
          {canUseFacial
            ? 'For your security we need a quick selfie before you can sign in again. We compare it with the photo from your identity check.'
            : 'We need to confirm your identity before you can sign in again.'}
        </Text>

        {!canUseFacial ? (
          <>
            <Banner
              tone="info"
              message={
                status?.available === false
                  ? 'Photo checks are unavailable right now. Reset your password to regain access.'
                  : 'This account has no photo on file to compare against. Reset your password to regain access.'
              }
            />
            <Button
              title="Reset my password"
              onPress={() => router.replace('/(auth)/login')}
              size="lg"
              style={styles.action}
            />
          </>
        ) : blocked ? (
          <>
            <Banner tone="error" message={error ?? 'Too many attempts.'} />
            <Button
              title="Reset my password instead"
              onPress={() => router.replace('/(auth)/login')}
              size="lg"
              style={styles.action}
            />
          </>
        ) : (
          <>
            <View style={styles.capture}>
              <SelfieCapture
                value={selfie}
                onCapture={(base64) => {
                  setSelfie(base64);
                  setError(null);
                }}
                onClear={() => setSelfie(null)}
                label="Take a selfie"
                hint="Face the camera in even light, with nothing covering your face."
              />
            </View>

            {error ? <Banner tone="error" message={error} /> : null}

            {attemptsLeft !== null && attemptsLeft <= 1 ? (
              <Banner
                tone="warning"
                message="One attempt left. If it fails, reset your password instead."
              />
            ) : null}

            <Button
              title="Confirm my identity"
              onPress={submit}
              disabled={!selfie}
              loading={submitting}
              size="lg"
              style={styles.action}
            />
          </>
        )}
      </View>

      <Button
        title="Back to sign in"
        variant="ghost"
        onPress={() => router.replace('/(auth)/login')}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, paddingHorizontal: 24, justifyContent: 'space-between' },
  body: { alignItems: 'center', gap: 12, paddingTop: 24 },
  badge: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 22, marginTop: 4 },
  message: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
  capture: { alignSelf: 'stretch', marginTop: 8 },
  action: { alignSelf: 'stretch', marginTop: 8 },
});
