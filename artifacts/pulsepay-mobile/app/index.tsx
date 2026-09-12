import { useCallback, useEffect, useRef, useState } from 'react';
import { Redirect, router } from 'expo-router';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useAuth } from '@/context/AuthContext';
import { useColors } from '@/hooks/useColors';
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
 *
 * ── AND THERE IS NO "SIGN IN INSTEAD" LINK AT ALL ANY MORE ────────────────────
 *
 * It used to sit under the Retry button as a secondary action, and it was actively destructive for
 * the reason above: every login runs `bindDeviceAndKillOtherSessions`, so a customer whose signal
 * dipped could evict their own other device by pressing the quieter of the two buttons on screen.
 *
 * Removing it is safe, and that is verified rather than assumed. A genuine 401 never reaches this
 * screen: `initAuth` diverts an unauthenticated session to `/(auth)/login` BEFORE it sets
 * `sessionCheckFailed`, so by construction every failure that renders this component is one where
 * the credential is intact and unverified — a timeout, a 502 mid-deploy, no signal. None of them
 * needs re-authentication, and offering it invited a customer to solve a network problem by
 * destroying a working session.
 */
function ConnectionRetry({ onRetry }: { onRetry: () => Promise<void> }) {
  const colors = useColors();
  const [retrying, setRetrying] = useState(false);
  /*
   * The backoff, so a customer cannot hammer a request that cannot yet succeed. The FIRST press is
   * always immediate — walking back into signal and pressing once is the common case — and only a
   * press that has just failed arms a wait. Schedule and labels live in `lib/retryBackoff.ts`, which
   * is pure and tested: this screen cannot be rendered in the test suite, so a schedule written
   * inline here would be unverifiable.
   */
  const [backoff, setBackoff] = useState<RetryBackoff>(NO_RETRY_BACKOFF);
  const [waitSeconds, setWaitSeconds] = useState(0);
  /*
   * Whether this component is still on screen when a retry resolves. `retrySessionCheck` cannot
   * report success — it awaits `initAuth()`, which sets context state rather than returning an
   * outcome — so "still mounted afterwards" IS the failure signal, and it is the same signal the
   * `setRetrying(false)` below has always relied on.
   */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /*
   * One tick a second while a wait is armed, and nothing at all when it is not. Driven from
   * `readyAt`, an instant, rather than by decrementing a counter — a decrementing counter drifts
   * against the clock and stops entirely if the OS throttles timers with the app backgrounded, which
   * would leave the button disabled with a countdown frozen mid-number.
   */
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
    // Guarded as well as disabled: a hardware keyboard or an accessibility action can activate a
    // control whose `disabled` prop is only advisory.
    if (retrying || waitSeconds > 0) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      // If the retry succeeded this component unmounts, so the state set is a no-op. If it
      // failed we are still here and the button has to become pressable again.
      setRetrying(false);
    }
    /*
     * Arm the next wait, or clear the schedule.
     *
     * Both branches are meaningful. Still mounted means the retry did not get the customer in, so
     * the next press waits longer. Unmounted means it worked — the schedule is discarded with the
     * component either way, and resetting it explicitly is what keeps that correct if this screen
     * ever stops unmounting on success. A backoff that outlives a success is a punishment rather
     * than a protection: the next genuine blip would open with a 30-second wait for no reason.
     */
    setBackoff((current) =>
      mounted.current ? afterFailedRetry(current, Date.now()) : afterSuccessfulRetry(),
    );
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
        ── ONE TITLE, WHATEVER THE PROBES FOUND ────────────────────────────────
        This rendered a different headline per verdict — "You're offline", "We can't connect right
        now", "PulsePay is having trouble". Each was accurate and each answered a question the
        customer had not asked: they asked to be let into their account. It also meant the first
        words of the app changed under them as the probes landed, from "Reconnecting…" to a
        diagnosis.

        The title now names what did not happen, which is the same fact in all five cases, and the
        BODY below carries the verdict. `sessionRecoveryHeadlineFor` still owns the string so the
        copy lives in a tested module rather than in JSX.

        Rendered unconditionally, including while the probes are in flight: the title makes no claim
        about the CAUSE, so there is nothing to wait for and nothing to correct a beat later.
      */}
      <Text style={[styles.title, { color: colors.foreground }]}>
        {sessionRecoveryHeadlineFor(verdict ?? 'unknown')}
      </Text>
      <Text style={[styles.body, { color: colors.mutedForeground }]}>
        {/*
          ── THE REQUESTED BODY IS THE DEFAULT, NOT THE ONLY ANSWER ────────────
          "We couldn't refresh your account data. Please check your connection and try again." is
          what most customers here need, so it is what `offline` and `unknown` get, verbatim.

          It is NOT used for the three verdicts that have already disproved it. This screen runs
          real probes on mount — ours and a neutral third party — and `ours_blocked`,
          `ours_erroring` and `healthy` each mean the customer's connection has been observed
          working. Telling them to check it is the exact defect those probes were added to
          eliminate: three release builds were spent chasing a certificate-pinning failure that
          looked identical to lost signal, with everybody staring at the one thing that was fine.

          `sessionRecoveryBodyFor` holds all five sentences. It is deliberately NOT
          `explanationFor`, which names pinning, DNS and the API host and ends "Send this screen to
          support" — that is a network tool's output and it stays on /diagnostics.

          While the probes are in flight the copy still makes no claim, exactly as before.
        */}
        {verdict ? sessionRecoveryBodyFor(verdict) : 'Checking your connection…'}
      </Text>
      <TouchableOpacity
        onPress={attempt}
        disabled={retrying || waitSeconds > 0}
        testID="button-retry-session"
        accessibilityRole="button"
        accessibilityState={{ disabled: retrying || waitSeconds > 0 }}
        style={[
          styles.button,
          {
            backgroundColor: colors.primary,
            borderRadius: colors.radius,
            opacity: retrying || waitSeconds > 0 ? 0.6 : 1,
          },
        ]}
      >
        {/*
          A label rather than a spinner, deliberately. launchWiring.test.ts forbids
          `ActivityIndicator` in this file: the launch reveal covers the auth window, and
          anything showing through a hung request has to degrade to stillness rather than
          to a spinner. That rule is about the loading canvas above, but honouring it here
          too costs nothing and a word says more than a spinner anyway.

          It matters more now that there is a wait to describe. "Retry in 4s" says the button is
          counting down; a spinner over a disabled button would say only that something is
          happening, which is the one thing the customer can already see is not true.
        */}
        <Text style={[styles.buttonText, { color: colors.primaryForeground }]}>
          {retryButtonLabel({ retrying, waitSeconds })}
        </Text>
      </TouchableOpacity>
      {/*
        ── A SUPPORT LINK, NOT A DIAGNOSTICS ONE ───────────────────────────────
        This read "Why can't it connect?" and opened `/diagnostics` — the on-device probe report,
        which exists so that a pinning failure can be told apart from lost signal in a form somebody
        can photograph. It earned its place: three builds were spent guessing at exactly that.

        It is still the wrong thing to put in front of a customer as their only way forward. What
        they want from this screen is a person. So this is "Contact Support" and it opens `/support`.
        `/diagnostics` is NOT deleted — only this link to it is. It remains reachable from Settings,
        which is where somebody hunting a cause looks, and the probes still run here and still shape
        the words above.

        One honest caveat: `/support` sits in the authenticated stack, and the state that renders
        this screen is precisely one where the session could not be confirmed — so it may not fully
        load. That is accepted. An escape hatch that sometimes fails is better than none, and the
        alternative is offering a customer a network diagnostic as their only option.
      */}
      <TouchableOpacity
        onPress={() => router.push('/support')}
        style={styles.secondary}
        testID="button-contact-support"
        accessibilityRole="button"
      >
        <Text style={[styles.secondaryText, { color: colors.primary }]}>Contact Support</Text>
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
