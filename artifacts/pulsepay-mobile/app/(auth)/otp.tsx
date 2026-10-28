import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/Button';
import { Banner } from '@/components/StateViews';
import { OtpInput } from '@/components/OtpInput';
import { AppDialog } from '@/components/AppDialog';
import { useSuppressAppLock } from '@/hooks/useSuppressAppLock';
import { toUserMessage } from '@/lib/errors';
import {
  classifyCodeFailure,
  CODE_LENGTH,
  formatCountdown,
  isCodeSubmittable,
  nextRouteAfterVerification,
  secondsRemaining,
  type VerificationChannel,
} from '@/lib/verification';

export default function OtpScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { user, verifyOtp, verifyPhone, resendOtp, logout } = useAuth();

  const params = useLocalSearchParams<{
    email: string;
    channel?: VerificationChannel;
    masked?: string;
    sandboxCode?: string;
    undeliverable?: string;
    resume?: string;
  }>();

  useSuppressAppLock();

  const email = params.email || user?.email || '';
  const channel: VerificationChannel = params.channel === 'phone' ? 'phone' : 'email';

  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);
  const [masked, setMasked] = useState(params.masked ?? '');
  const [sandboxCode, setSandboxCode] = useState(params.sandboxCode ?? '');
  const [undeliverable, setUndeliverable] = useState(params.undeliverable === '1');

  const [issuedAt, setIssuedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const secondsLeft = secondsRemaining(issuedAt, now);

  /*
   * Coming back to an unfinished registration (a relaunch, or signing in again) lands here with
   * no code in flight, so one is sent — once per visit, not on every render.
   */
  const resumeSent = useRef(false);
  useEffect(() => {
    if (params.resume !== '1' || resumeSent.current || !email) return;
    resumeSent.current = true;
    void handleResend();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.resume, email]);

  /*
   * Signed in but not finished (the phone step): "back" has nowhere safe to go — the app is closed
   * to them until this is done. Offer to finish later instead, which signs out; their progress is
   * on the server and they resume here at the next sign-in.
   */
  const [leaving, setLeaving] = useState(false);
  const goBack = () => {
    if (user) {
      setLeaving(true);
      return;
    }
    if (router.canGoBack()) router.back();
    else router.replace('/(auth)/login');
  };

  useEffect(() => {
    if (secondsLeft === 0) setExpired(true);
  }, [secondsLeft]);

  const handleVerify = async () => {
    if (!isCodeSubmittable(channel, code)) {
      setError(
        channel === 'phone'
          ? 'Enter the code we sent to your phone.'
          : `Enter the full ${CODE_LENGTH}-digit code.`,
      );
      return;
    }

    setError('');
    setLoading(true);
    try {
      if (channel === 'phone') {
        const result = await verifyPhone(email, code.trim());
        router.replace(
          result.onboardingStep === 'COMPLETE' ? '/(tabs)' : '/onboarding/profile',
        );
        return;
      }

      const result = await verifyOtp(email, code.trim());
      const next = nextRouteAfterVerification({
        step: result.onboardingStep,
        phoneVerificationRequired: result.phoneVerificationRequired,
      });

      if (next === 'phone') {
        try {
          const issued = await resendOtp(email, 'phone');
          router.replace({
            pathname: '/(auth)/otp',
            params: {
              email,
              channel: 'phone',
              masked: issued.masked ?? '',
              sandboxCode: issued.sandboxCode ?? '',
              undeliverable: issued.undeliverable ? '1' : '0',
            },
          });
        } catch {
          router.replace({
            pathname: '/(auth)/otp',
            params: { email, channel: 'phone' },
          });
        }
        return;
      }

      router.replace(next === 'profile' ? '/onboarding/profile' : '/(tabs)');
    } catch (err) {
      const { failure, attemptsLeft: left } = classifyCodeFailure(err as never);

      switch (failure) {
        case 'expired':
          setExpired(true);
          setError('That code has expired. Request a new one.');
          setCode('');
          break;
        case 'exhausted':
          setExpired(true);
          setError(
            'Too many incorrect attempts on that code. Request a new one to continue.',
          );
          setCode('');
          break;
        case 'incorrect':
          setAttemptsLeft(left ?? null);
          setError(
            left && left > 0
              ? `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`
              : 'That code is not right.',
          );
          setCode('');
          break;
        case 'already-verified':
          router.replace(channel === 'phone' ? '/(tabs)' : '/(auth)/login');
          return;
        default:
          setError(toUserMessage(err, 'auth'));
          setCode('');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    setResending(true);
    setError('');
    try {
      const issued = await resendOtp(email, channel);
      setMasked(issued.masked ?? masked);
      setSandboxCode(issued.sandboxCode ?? '');
      setUndeliverable(issued.undeliverable);
      setIssuedAt(Date.now());
      setExpired(false);
      setAttemptsLeft(null);
      setCode('');
    } catch (err) {
      setError(toUserMessage(err, 'auth'));
    } finally {
      setResending(false);
    }
  };

  const destination = masked || (channel === 'email' ? email : 'your phone');

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View
        style={[
          styles.container,
          { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 32 },
        ]}
      >
        <TouchableOpacity
          onPress={goBack}
          style={styles.back}
          hitSlop={10}
        >
          <Feather name="arrow-left" size={22} color={colors.foreground} />
        </TouchableOpacity>

        <View style={styles.header}>
          <View style={[styles.iconWrap, { backgroundColor: `${colors.primary}18` }]}>
            <Feather
              name={channel === 'phone' ? 'smartphone' : 'mail'}
              size={32}
              color={colors.primary}
            />
          </View>
          <Text style={[styles.title, { color: colors.foreground }]}>
            {channel === 'phone' ? 'Verify your phone' : 'Check your email'}
          </Text>
          <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
            We sent a code to{'\n'}
            <Text
              style={{
                color: colors.foreground,
                fontFamily: 'PlusJakartaSans_600SemiBold',
              }}
            >
              {destination}
            </Text>
          </Text>
        </View>

        {}
        {sandboxCode ? (
          <Banner
            tone="warning"
            title="Test mode"
            message={`Use code ${sandboxCode}. No SMS is sent in test mode.`}
          />
        ) : undeliverable ? (
          <Banner
            tone="warning"
            title="We could not send an SMS"
            message="Text delivery is unavailable right now. Tap Resend to try again, or contact support if it keeps failing."
          />
        ) : null}

        <AppDialog
          visible={leaving}
          tone="info"
          title="Finish later?"
          message="Your progress is saved. Sign in again any time and you will continue from this step."
          actions={[
            { label: 'Keep going' },
            {
              label: 'Sign out',
              quiet: true,
              onPress: () => {
                void (async () => {
                  await logout();
                  router.replace('/(auth)/login');
                })();
              },
            },
          ]}
          onDismiss={() => setLeaving(false)}
        />

        <OtpInput
          value={code}
          onChange={(next) => {
            setCode(next);
            if (error) setError('');
          }}
          editable={!loading}
          onSubmit={handleVerify}
        />

        {error ? (
          <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text>
        ) : attemptsLeft !== null && attemptsLeft > 0 ? (
          <Text style={[styles.hint, { color: colors.mutedForeground }]}>
            {attemptsLeft} {attemptsLeft === 1 ? 'try' : 'tries'} left on this code.
          </Text>
        ) : !expired ? (
          <Text style={[styles.hint, { color: colors.mutedForeground }]}>
            This code expires in {formatCountdown(secondsLeft)}.
          </Text>
        ) : null}

        <Button
          title="Verify"
          onPress={handleVerify}
          loading={loading}
          disabled={!isCodeSubmittable(channel, code) || expired}
          size="lg"
        />

        <View style={styles.resend}>
          <Text style={[styles.resendText, { color: colors.mutedForeground }]}>
            Didn&apos;t get it?{' '}
          </Text>
          <TouchableOpacity onPress={handleResend} disabled={resending} hitSlop={8}>
            <Text
              style={[
                styles.resendLink,
                { color: resending ? colors.mutedForeground : colors.primary },
              ]}
            >
              {resending ? 'Sending…' : 'Resend code'}
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { flex: 1, paddingHorizontal: 24, gap: 20 },
  back: { alignSelf: 'flex-start', padding: 4 },
  header: { alignItems: 'center', gap: 12 },
  iconWrap: {
    width: 72,
    height: 72,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 26, letterSpacing: 0 },
  subtitle: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 15,
    textAlign: 'center',
    lineHeight: 22,
  },
  error: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    textAlign: 'center',
  },
  hint: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12.5,
    textAlign: 'center',
  },
  resend: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center' },
  resendText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  resendLink: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});
