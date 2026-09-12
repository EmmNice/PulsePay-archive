import { useCallback, useEffect, useState } from 'react';
import { Redirect, router } from 'expo-router';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useAuth } from '@/context/AuthContext';
import { useColors } from '@/hooks/useColors';
import { runProbes } from '@/lib/diagnostics';
import {
  classify,
  customerExplanationFor,
  sessionRecoveryHeadlineFor,
  sessionRecoveryIconFor,
  type Verdict,
} from '@/lib/diagnosticsLogic';

/**
 * The launch decision: which destination a cold start lands on.
 *
 * ## Why there is no spinner here any more
 *
 * This used to render a large `ActivityIndicator` while `isLoading` was true. That was
 * one of five visual states a cold launch went through, and it was the one that made
 * the app feel slow — a bare spinner on an empty canvas, sitting between the native
 * splash and the login form.
 *
 * `LaunchReveal` (mounted in `_layout.tsx`, above the lock gate) now covers this whole
 * window with the brand sequence, and deliberately holds until the session check has
 * finished before it dissolves. So by the time anything here is visible, `isLoading` is
 * already false and the redirect below has already been decided.
 *
 * The waiting branch is kept as a plain background-coloured `View`, not deleted: the
 * reveal has a ceiling on how long it will wait for a hung `/api/auth/me`, and if it
 * gives up early this is what shows through. A flat canvas in the launch colour is the
 * right thing to reveal — it is indistinguishable from the reveal's own background, so
 * a slow network degrades to stillness rather than to a spinner.
 *
 * ## What that flat canvas was NOT allowed to be: silent for forty seconds
 *
 * Stillness is right for a moment. It is not right for the whole of a hung request: the
 * reveal handed off at its 4s ceiling while `/api/auth/me` still had up to 45s to run,
 * so a customer on bad signal spent ~41s looking at nothing, with no way to tell a slow
 * launch from a broken app. Two of the three fixes are elsewhere — the request is now
 * bounded (`LAUNCH_SESSION_CHECK_TIMEOUT_MS`) and the retry no longer re-enters this
 * branch — and the third is `LaunchWait` below: the same flat canvas, which after a
 * grace period says in words that it is still connecting. Still no spinner.
 */
export default function Index() {
  const { user, isLoading, sessionCheckFailed, retrySessionCheck } = useAuth();
  const colors = useColors();

  if (isLoading) {
    return <LaunchWait />;
  }

  /*
   * ── "We could not ask" is not "you are signed out" ──────────────────────────────
   *
   * This redirected to the login screen whenever `user` was null, and `user` is null after
   * ANY failed session check — a 502 during an API deploy, a timeout, a launch with no
   * signal. `initAuth` deliberately keeps the session cookie in those cases, and its comment
   * conceded the rest: "The customer sees the sign-in screen for this launch."
   *
   * From the customer's side that is being signed out. They are looking at a password field
   * with a perfectly valid session sitting in the Keystore, and typing the password is the
   * only way they know to get past it. It is the other half of the "it logs me out
   * sometimes" report — the half that survived the fix to stop discarding the credential.
   *
   * Offering a retry keeps them signed in across a deploy or a tunnel. Checked BEFORE
   * `!user` because both are true at once and this is the more specific case.
   */
  if (sessionCheckFailed && !user) {
    return <ConnectionRetry onRetry={retrySessionCheck} />;
  }

  if (!user) return <Redirect href="/(auth)/login" />;
  /*
   * A signed-in launch goes straight to the app. Locking is NOT decided here.
   *
   * There used to be a second branch — `if (biometricEnabled) redirect to
   * /(auth)/unlock` — which sent biometric users to a SEPARATE lock screen (the
   * PulsePay-logo + padlock one) on cold start, while every OTHER lock (returning
   * from background, idle timeout) was handled by `AppLockGate` and showed the
   * customer's PROFILE AVATAR instead. Two different lock screens at two different
   * moments, which read as inconsistent and was reported as such.
   *
   * `AppLockGate` (mounted over the whole navigator in `_layout.tsx`) already
   * fails closed on a cold start — no stored activity timestamp means it locks —
   * so it covers this case too, with the same avatar screen and the same biometric
   * prompt as every other lock. So there is one lock screen now, not two.
   */
  return <Redirect href="/(tabs)" />;
}

/**
 * How long the canvas stays completely flat before it says anything.
 *
 * Sized so a NORMAL launch never reaches it. The reveal only hands off at
 * `LAUNCH_AUTH_WAIT_CEILING_MS` (4s) if auth has NOT resolved, so anything visible here is already
 * a launch that has gone wrong — but the hand-off is a dissolve, and text appearing underneath it
 * mid-fade would read as a glitch rather than as information. A second and a half is past the
 * dissolve and far short of the point where a customer starts to wonder.
 */
const LAUNCH_WAIT_DISCLOSE_MS = 1500;

/**
 * The `isLoading` canvas: flat, then quietly honest.
 *
 * ## Why a component with a timer rather than text rendered outright
 *
 * The fast path must render EXACTLY what it renders today — a bare background-coloured `View`,
 * indistinguishable from the reveal's own background — because the reveal is normally still on top
 * of this and still dissolving. Text present from the first frame would flash under the fade on
 * every single launch, which is a regression for everybody in order to help the few on bad signal.
 *
 * So the disclosure is on a timer, local to this component. It mounts, it renders nothing but the
 * canvas, and only if it is STILL MOUNTED `LAUNCH_WAIT_DISCLOSE_MS` later does it say anything. A
 * launch that resolves normally unmounts long before the timer fires and the customer sees the
 * flat canvas and nothing else, exactly as before.
 *
 * ## Why there is no spinner, and never may be
 *
 * `launchWiring.test.ts` forbids `ActivityIndicator` in this file. That rule is not arbitrary: the
 * whole point of the brand reveal was to remove the spinner-on-empty-canvas that made the app feel
 * slow, and reintroducing one here at the exact moment the reveal gives up would restore the defect
 * it was built to fix. Words are also simply better — a spinner says "something is happening",
 * which the customer can already see is not true; a sentence says WHAT is happening and that
 * nothing is broken.
 */
function LaunchWait() {
  const colors = useColors();
  const [disclose, setDisclose] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setDisclose(true), LAUNCH_WAIT_DISCLOSE_MS);
    return () => clearTimeout(timer);
  }, []);

  /*
   * The normal path: the flat canvas, byte for byte what this branch used to return. Kept as a
   * separate early return rather than a conditional child so the fast path constructs nothing
   * extra at all.
   */
  if (!disclose) {
    return <View style={{ flex: 1, backgroundColor: colors.background }} />;
  }

  return (
    <View style={[styles.wrap, { backgroundColor: colors.background }]}>
      {/*
        Present tense and no blame. At this point we do not yet know whether the fault is the
        signal or ours — `ConnectionRetry`, which follows if the check actually fails, runs the
        probes and says which. Until then the only honest claim is that it is still going.
      */}
      <Text style={[styles.waitTitle, { color: colors.foreground }]}>Still connecting…</Text>
      <Text style={[styles.body, { color: colors.mutedForeground }]}>
        This is taking longer than usual. Hang on a moment — you are still signed in.
      </Text>
    </View>
  );
}

/**
 * Shown when the session could not be verified for a reason that is not the customer's.
 *
 * Deliberately does NOT offer "sign in" as the primary action. The session is very probably
 * still valid, and signing in again would issue a fresh one — which, because every login
 * runs `bindDeviceAndKillOtherSessions`, also evicts the customer's other device. Making
 * the destructive path the obvious one is how a transient network blip turns into two
 * devices fighting over a binding.
 */
function ConnectionRetry({ onRetry }: { onRetry: () => Promise<void> }) {
  const colors = useColors();
  const [retrying, setRetrying] = useState(false);
  /*
   * Which of the three failures this actually is. Null while the probes run — the copy makes
   * no claim until there is an answer, rather than asserting "check your connection" and
   * possibly contradicting itself a second later.
   */
  const [verdict, setVerdict] = useState<Verdict | null>(null);

  /** Run the probes, and re-run them on every retry so the diagnosis cannot go stale. */
  const diagnose = useCallback(async () => {
    try {
      const results = await runProbes();
      setVerdict(classify(results));
    } catch {
      // The probes are the diagnosis; if they cannot run we simply do not claim one, and the
      // fallback headline stands.
      setVerdict(null);
    }
  }, []);

  useEffect(() => {
    void diagnose();
  }, [diagnose]);

  const attempt = async () => {
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      // If the retry succeeded this component unmounts, so the state set is a no-op. If it
      // failed we are still here and the button has to become pressable again.
      setRetrying(false);
    }
    // Re-diagnose after a failed retry: the cause may have changed (signal came back but the
    // API is still down), and repeating a stale verdict is how a customer stops trusting it.
    void diagnose();
  };

  return (
    <View style={[styles.wrap, { backgroundColor: colors.background }]}>
      {/*
        The icon follows the verdict too, because it makes a claim of its own.

        It was `wifi-off` for `offline` and `cloud-off` for everything else — including `healthy`,
        where the probes have just CONFIRMED the transport works. A crossed-out cloud over "your
        connection is fine" is the same contradiction the headline had.
      */}
      <View style={[styles.iconWrap, { backgroundColor: `${colors.warning}18` }]}>
        <Feather name={sessionRecoveryIconFor(verdict)} size={30} color={colors.warning} />
      </View>
      {/*
        ── Say which of the three things went wrong ────────────────────────────
        This screen used to state, unconditionally: "You are still signed in. We just could
        not confirm it — check your connection and try again."

        That sentence is right for one of the three reasons a customer lands here and
        actively misleading for the other two. It tells somebody whose signal is fine to go
        and look at their signal, and it takes the blame off us when the fault IS ours — the
        pinning incident behind the /diagnostics link was exactly that, and it cost three
        builds of guessing.

        So the probes now run HERE, on mount, and the wording follows the answer. They
        already existed one tap away behind "Why can't it connect?"; the only thing missing
        was running them before asking the customer to draw the conclusion. While they are in
        flight the copy makes no claim at all rather than guessing and correcting itself.
      */}
      {/*
        While the probes are in flight this said "Can't reach PulsePay" — an accusation made before
        anything had been checked, and the first words of the app on a weak signal. "Reconnecting"
        is what is actually happening, and it is true whichever way the checks come out.
      */}
      {/*
        ── `sessionRecoveryHeadlineFor`, NOT `headlineFor` ──────────────────────
        
        This called `headlineFor`, whose `healthy` string is "Connection to PulsePay is working".
        That is the right answer inside /diagnostics, where the customer asked about the
        connection. Here they asked to be let into their account, so it put a success sentence at
        the top of a screen with an error icon, a Try again button and a Sign in instead link.
        
        Reported as exactly that. The two screens ask different questions and need different
        answers for this one verdict; the other four delegate, so they cannot drift apart.
      */}
      <Text style={[styles.title, { color: colors.foreground }]}>
        {verdict ? sessionRecoveryHeadlineFor(verdict) : 'Reconnecting…'}
      </Text>
      <Text style={[styles.body, { color: colors.mutedForeground }]}>
        {verdict
          ? /*
             * The CUSTOMER explanation, plus the one reassurance that is true in every case:
             * nothing has signed them out. The fear this screen creates is "have I lost my
             * account", and the answer is no.
             *
             * This rendered `explanationFor(...)`, which is written for /diagnostics — it names
             * certificate pinning, DNS and the API host, and ends "Send this screen to support."
             * Accurate, and the output of a network tool on the first screen a customer sees. The
             * headline had already been made human; this paragraph had not, which is what kept
             * being reported as not standard. The full diagnosis is one tap away, under "Why
             * can't it connect?", where somebody looking for a cause will actually read it.
             */
              `${customerExplanationFor(verdict)} You are still signed in.`
          : 'Checking your connection…'}
      </Text>
      <TouchableOpacity
        onPress={attempt}
        disabled={retrying}
        testID="button-retry-session"
        style={[
          styles.button,
          { backgroundColor: colors.primary, borderRadius: colors.radius, opacity: retrying ? 0.6 : 1 },
        ]}
      >
        {/*
          A label rather than a spinner, deliberately. launchWiring.test.ts forbids
          `ActivityIndicator` in this file: the launch reveal covers the auth window, and
          anything showing through a hung request has to degrade to stillness rather than
          to a spinner. That rule is about the loading canvas above, but honouring it here
          too costs nothing and a word says more than a spinner anyway.
        */}
        <Text style={[styles.buttonText, { color: colors.primaryForeground }]}>
          {retrying ? 'Trying…' : 'Try again'}
        </Text>
      </TouchableOpacity>
      <TouchableOpacity onPress={() => router.replace('/(auth)/login')} style={styles.secondary}>
        <Text style={[styles.secondaryText, { color: colors.mutedForeground }]}>
          Sign in instead
        </Text>
      </TouchableOpacity>
      {/*
        The way out of a diagnosis loop.

        "Check your connection and try again" is the right thing to tell somebody whose
        connection is genuinely down, and useless when it is not — and it was not: the phone
        had working internet and this app alone could not reach its own API, because
        certificate pinning was refusing a rotated certificate. From here that looked
        identical to a lost signal, so three builds were spent guessing at it.

        `/diagnostics` distinguishes the two on the device, in a form somebody can
        photograph. Placed last and styled quietly: most people who see this screen really
        do just have bad signal, and should press the button above.
      */}
      <TouchableOpacity
        onPress={() => router.push('/diagnostics')}
        style={styles.secondary}
        testID="button-open-diagnostics"
      >
        <Text style={[styles.secondaryText, { color: colors.primary }]}>
          Why can't it connect?
        </Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, gap: 14 },
  iconWrap: { width: 64, height: 64, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 22, letterSpacing: -0.4, textAlign: 'center' },
  /*
   * Smaller and lighter than `title`. This is a "please wait", not a failure — it should read as
   * quiet reassurance underneath a dissolving brand mark, not as an error heading.
   */
  waitTitle: { fontFamily: 'Outfit_700Bold', fontSize: 18, letterSpacing: -0.3, textAlign: 'center' },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 21, textAlign: 'center' },
  button: {
    marginTop: 10,
    minWidth: 200,
    height: 52,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  buttonText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  secondary: { paddingVertical: 10, paddingHorizontal: 16 },
  secondaryText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
});
