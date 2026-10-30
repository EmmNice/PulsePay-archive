import { useCallback, useEffect, useRef, useState } from 'react';
import { Redirect } from 'expo-router';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useAuth } from '@/context/AuthContext';
import { registrationHref, registrationStop } from '@/lib/registrationGate';
import { useColors } from '@/hooks/useColors';
import { TopLoadingBar } from '@/components/TopLoadingBar';
import { runProbes } from '@/lib/diagnostics';
import {
  classify,
  sessionRecoveryBodyFor,
  sessionRecoveryHeadlineFor,
  sessionRecoveryIconFor,
  type Verdict,
} from '@/lib/diagnosticsLogic';
import {
  afterFailedRetry,
  afterSuccessfulRetry,
  NO_RETRY_BACKOFF,
  retryButtonLabel,
  retryWaitSeconds,
  type RetryBackoff,
} from '@/lib/retryBackoff';

export default function Index() {
  const { user, isLoading, sessionCheckFailed, retrySessionCheck } = useAuth();
  const colors = useColors();

  if (isLoading) {
    return <LaunchWait />;
  }

  if (sessionCheckFailed && !user) {
    return <ConnectionRetry onRetry={retrySessionCheck} />;
  }

  if (!user) return <Redirect href="/(auth)/login" />;
  // Back to the exact registration step they stopped at, never the dashboard. See registrationGate.ts.
  const stop = registrationStop(user);
  if (stop) return <Redirect href={registrationHref(stop, user.email)} />;
  return <Redirect href="/(tabs)" />;
}

// The sliding line at the top shows progress from the first moment, so the words wait longer. A
// cold launch from Nigeria often refreshes the sign-in token and then checks the session: two
// trips to the server, which routinely takes more than 1.5 seconds.
const LAUNCH_WAIT_DISCLOSE_MS = 4000;

function LaunchWait() {
  const colors = useColors();
  const [disclose, setDisclose] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setDisclose(true), LAUNCH_WAIT_DISCLOSE_MS);
    return () => clearTimeout(timer);
  }, []);

  if (!disclose) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.background }}>
        <TopLoadingBar visible />
      </View>
    );
  }

  return (
    <View style={[styles.wrap, { backgroundColor: colors.background }]}>
      <TopLoadingBar visible />
      {}
      <Text style={[styles.waitTitle, { color: colors.foreground }]}>Still connecting…</Text>
      <Text style={[styles.body, { color: colors.mutedForeground }]}>
        This is taking longer than usual. Hang on a moment — you are still signed in.
      </Text>
    </View>
  );
}

function ConnectionRetry({ onRetry }: { onRetry: () => Promise<void> }) {
  const colors = useColors();
  const [retrying, setRetrying] = useState(false);
  const [backoff, setBackoff] = useState<RetryBackoff>(NO_RETRY_BACKOFF);
  const [waitSeconds, setWaitSeconds] = useState(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (backoff.readyAt <= Date.now()) {
      setWaitSeconds(0);
      return;
    }
    const tick = () => setWaitSeconds(retryWaitSeconds(backoff, Date.now()));
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [backoff]);
  const [verdict, setVerdict] = useState<Verdict | null>(null);

  const diagnose = useCallback(async () => {
    try {
      const results = await runProbes();
      setVerdict(classify(results));
    } catch {
      setVerdict(null);
    }
  }, []);

  useEffect(() => {
    void diagnose();
  }, [diagnose]);

  const attempt = async () => {
    if (retrying || waitSeconds > 0) return;
    await runAttempt();
  };
  const runAttempt = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
    setBackoff((current) =>
      mounted.current ? afterFailedRetry(current, Date.now()) : afterSuccessfulRetry(),
    );
    void diagnose();
  };
  const attemptRef = useRef(runAttempt);
  attemptRef.current = runAttempt;

  /*
   * Keep trying without being asked. On a slow 2G/3G network the next try usually gets through,
   * and the customer should not have to keep tapping for it. The first try comes 2 seconds after
   * this screen appears; the waits then grow to 30 seconds. Retry still works at any time.
   */
  useEffect(() => {
    setBackoff((current) => (current.failures === 0 ? afterFailedRetry(current, Date.now()) : current));
  }, []);
  useEffect(() => {
    if (retrying || backoff.failures === 0) return;
    const timer = setTimeout(() => void attemptRef.current(), Math.max(0, backoff.readyAt - Date.now()));
    return () => clearTimeout(timer);
  }, [backoff, retrying]);

  return (
    <View style={[styles.wrap, { backgroundColor: colors.background }]}>
      <TopLoadingBar visible={retrying} />
      {}
      <View style={[styles.iconWrap, { backgroundColor: colors.secondary }]}>
        <Feather name={sessionRecoveryIconFor(verdict)} size={30} color={colors.primaryFill} />
      </View>
      {}
      <Text style={[styles.title, { color: colors.foreground }]}>
        {sessionRecoveryHeadlineFor(verdict ?? 'unknown')}
      </Text>
      <Text style={[styles.body, { color: colors.mutedForeground }]}>
        {}
        {verdict ? sessionRecoveryBodyFor(verdict) : 'Checking your connection…'}
      </Text>
      <TouchableOpacity
        onPress={() => void attempt()}
        disabled={retrying || waitSeconds > 0}
        testID="button-retry-session"
        accessibilityRole="button"
        accessibilityState={{ disabled: retrying || waitSeconds > 0 }}
        style={[
          styles.button,
          {
            backgroundColor: colors.primaryFill,
            borderRadius: colors.radius,
            opacity: retrying || waitSeconds > 0 ? 0.75 : 1,
          },
        ]}
      >
        {}
        <Text style={[styles.buttonText, { color: '#FFFFFF' }]}>
          {retryButtonLabel({ retrying, waitSeconds })}
        </Text>
      </TouchableOpacity>
      {/*
        No "Contact Support" here. This screen means the app cannot reach PulsePay — almost always
        no connection — and the in-app support centre needs that same connection, so the link opened
        a screen of spinners. Retry is the one action that can work from here.
      */}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, gap: 14 },
  iconWrap: { width: 72, height: 72, borderRadius: 36, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 22, letterSpacing: 0, textAlign: 'center' },
  waitTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18, letterSpacing: 0, textAlign: 'center' },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 21, textAlign: 'center' },
  button: {
    marginTop: 18,
    alignSelf: 'stretch',
    height: 52,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  buttonText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 16 },
  secondary: { paddingVertical: 10, paddingHorizontal: 16 },
  secondaryText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
});
