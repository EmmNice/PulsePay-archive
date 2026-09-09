import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  type AppStateStatus,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/Button';
import { Avatar } from '@/components/Avatar';
import { initials } from '@/lib/profileLogic';
import {
  checkBiometricAvailability,
  clearBackgroundedAt,
  markBackgrounded,
  readBackgroundedAt,
  readLockMode,
  shouldLockAfterBackground,
  subscribeLockMode,
} from '@/lib/appLock';
import {
  IDLE_CHECK_INTERVAL_MS,
  TRANSIENT_INACTIVE_GRACE_MS,
  idleLockDelayFor,
  shouldLockAfterIdle,
  type LockMode,
} from '@/lib/lockPolicy';
import { isLockSuppressed } from '@/lib/lockSuppression';
import { markFinNeedsFreshThread } from '@/lib/finThreadReset';

/**
 * The app lock.
 *
 * ## Why this file exists
 *
 * Everything needed for a privacy lock was already written and none of it was
 * ever called. `lib/appLock.ts` had `markBackgrounded`, `readBackgroundedAt` and
 * `attemptBiometricUnlock`; `lib/lockPolicy.ts` had the timing rules;
 * `AuthContext` exposed `biometricUnlock` and `unlockWithPassword`. But there
 * was no `AppState` listener and no lock screen anywhere in the app, so a
 * customer who switched "Biometric unlock" on in Settings had their preference
 * saved and then nothing whatsoever happened — the app never locked and never
 * prompted. That is exactly the reported "biometric lock is not working": the
 * toggle was fine, the gate did not exist.
 *
 * ## What it is, and what it is not
 *
 * A PRIVACY gate over an already-authenticated session — the same thing web's
 * `features/security/lockPolicy.ts` says of itself. It is not an authorisation
 * boundary: the session cookie stays valid while locked, and what actually
 * protects money is the server-side transaction-PIN gate. What this stops is
 * whoever picks up an unlocked handset from reading balances and history.
 *
 * ## Failing closed
 *
 * `shouldLockAfterBackground` returns true when there is no stored timestamp, so
 * a cold start locks. Unlocking requires either an affirmative OS biometric
 * success or a SERVER-verified password — `lib/appLock.ts` returns locked for
 * every other biometric outcome including thrown errors, and the password is
 * never checked on the device.
 *
 * Signed-out users are never gated: there is nothing private on screen, and
 * locking the login form would be a dead end.
 */
export function AppLockGate({ children }: { children: React.ReactNode }) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { user, isLoading, biometricEnabled, biometricUnlock, unlockWithPassword, logout, resetFinThread } =
    useAuth();

  const [locked, setLocked] = useState(false);
  const [checking, setChecking] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showPasswordEntry, setShowPasswordEntry] = useState(false);
  /** Reveal toggle for the password field, matching web's eye button. */
  const [showPassword, setShowPassword] = useState(false);
  const [biometricAttempted, setBiometricAttempted] = useState(false);

  const appState = useRef<AppStateStatus>(AppState.currentState);
  const signedIn = !!user;

  /*
   * The fuse for a transient `inactive`. See TRANSIENT_INACTIVE_GRACE_MS — a
   * screenshot, the notification shade and the OS biometric dialog all report
   * `inactive` without the customer having gone anywhere, so nothing is recorded
   * until this fires.
   */
  const inactiveFuse = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Whether a departure was actually committed, so `active` knows to evaluate. */
  const departed = useRef(false);
  /*
   * Whether THIS lock has already marked Fin for a fresh conversation.
   *
   * `engageLock` runs on every return to foreground, including the ones the biometric prompt
   * itself causes, so without this the flag would be re-marked repeatedly while the customer is
   * still standing at the unlock screen. Re-armed in `finishUnlock` so the next lock marks again.
   */
  const markedFreshThread = useRef(false);
  /** Wall-clock of the last user interaction, for the idle timeout. */
  const lastActivity = useRef<number>(Date.now());
  const [lockMode, setLockMode] = useState<LockMode | null>(null);
  /** Whether the hardware can authenticate at all — see the effect below. */
  const [biometricAvailable, setBiometricAvailable] = useState(false);

  const clearFuse = useCallback(() => {
    if (inactiveFuse.current) {
      clearTimeout(inactiveFuse.current);
      inactiveFuse.current = null;
    }
  }, []);

  /** Engage the lock, resetting prompt state only on a real unlocked → locked edge. */
  const engageLock = useCallback(() => {
    /*
     * `setLocked(true)` is idempotent, but resetting the attempt flags is NOT —
     * and this runs on every return to foreground, including the ones caused by
     * the biometric prompt itself. iOS reports 'inactive' while a system dialog
     * is up and 'active' when it closes, so resetting `biometricAttempted`
     * unconditionally would re-arm the auto-prompt effect the moment the prompt
     * closed, and prompt again, forever.
     */
    setLocked((wasLocked) => {
      if (!wasLocked) {
        setBiometricAttempted(false);
        setShowPasswordEntry(false);
        setError(null);
      }
      return true;
    });

    /*
     * Mark Fin for a fresh thread on the TRANSITION into locked.
     *
     * Marked here rather than at unlock so the intent survives the app being killed while locked:
     * the flag is persisted, so the next launch or the next unlock spends it either way.
     *
     * Guarded by a ref rather than by the `wasLocked` branch above, because `engageLock` runs on
     * every return to foreground — including the ones the biometric prompt itself causes — and
     * because a persisted write does not belong inside a state updater React may run twice.
     */
    if (!markedFreshThread.current) {
      markedFreshThread.current = true;
      void markFinNeedsFreshThread();
    }
  }, []);

  /** Ask the policy whether we should be locked right now. */
  const evaluateLock = useCallback(async () => {
    if (!signedIn) return;
    /*
     * A screen is deliberately holding the lock open — the OTP flow, which needs
     * the customer to fetch a code from their email and come back. Locking here
     * would strand them on an unlock screen over a half-filled form.
     */
    if (isLockSuppressed()) return;
    setChecking(true);
    try {
      const [mode, backgroundedAt] = await Promise.all([readLockMode(), readBackgroundedAt()]);
      setLockMode(mode);
      if (shouldLockAfterBackground({ mode, backgroundedAt, now: Date.now() })) {
        engageLock();
        return;
      }
      /*
       * The absence was forgiven — inside the transient grace, inside a timed
       * delay, or the customer chose `never`. Drop the record.
       *
       * Leaving it behind fails OPEN on the next cold start: a stored timestamp
       * from a two-second glance would still be well inside a 5-minute delay an
       * hour later, so an app killed in the foreground and relaunched would read
       * that stale value as "recently active" and skip the lock. With no record,
       * `shouldLockAfterBackground` locks, which is the direction to fail in.
       */
      await clearBackgroundedAt();
      // Coming back IS activity. Without this the idle timer would still hold a
      // timestamp from before the departure and could lock on its next tick.
      lastActivity.current = Date.now();
    } finally {
      setChecking(false);
    }
  }, [signedIn, engageLock]);

  /*
   * Evaluate once auth has resolved. Waiting for `isLoading` matters: before it
   * resolves `user` is null, and treating that as "signed out" would skip the
   * lock on every cold start — the exact case the policy is most careful about.
   */
  useEffect(() => {
    if (isLoading) return;
    if (!signedIn) {
      setLocked(false);
      return;
    }
    void evaluateLock();
  }, [isLoading, signedIn, evaluateLock]);

  /*
   * The AppState listener.
   *
   * ## What was wrong
   *
   * This used to call `markBackgrounded()` the instant AppState reported
   * `inactive`, and then lock on the way back. `inactive` is NOT leaving the app.
   * Both platforms pass through it for things that happen while the customer is
   * still holding the phone and looking at the screen: taking a screenshot,
   * pulling down the notification shade, an incoming-call banner, Control Centre,
   * a permission sheet, and the OS biometric dialog itself. With the default
   * "lock immediately" that meant screenshotting the app locked it — reported as
   * biometrics being demanded "even when I don't go" anywhere.
   *
   * ## What it does now
   *
   *   background        → a real departure. Record immediately, no fuse.
   *   inactive          → start a fuse. Only a fuse that BURNS records anything.
   *   active            → cancel the fuse; evaluate only if a departure was
   *                       actually committed.
   *
   * A screenshot therefore records nothing and cannot lock the app, while
   * genuinely switching away still locks exactly as before.
   */
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      const prev = appState.current;
      appState.current = next;
      if (!signedIn) return;

      if (next === 'background') {
        clearFuse();
        departed.current = true;
        void markBackgrounded();
        return;
      }

      if (next === 'inactive') {
        // Transient until proven otherwise.
        if (inactiveFuse.current) return;
        inactiveFuse.current = setTimeout(() => {
          inactiveFuse.current = null;
          // Still not active — the customer really did leave.
          if (appState.current !== 'active') {
            departed.current = true;
            void markBackgrounded();
          }
        }, TRANSIENT_INACTIVE_GRACE_MS);
        return;
      }

      if (next === 'active') {
        clearFuse();
        // Coming back from a real departure. A bare inactive→active round trip
        // (screenshot, shade, biometric dialog) never set this, so it is ignored.
        if (departed.current) {
          departed.current = false;
          void evaluateLock();
        } else if (prev !== 'active') {
          // Interaction, not a departure — keep the idle timer honest.
          lastActivity.current = Date.now();
        }
      }
    });
    return () => {
      clearFuse();
      sub.remove();
    };
  }, [signedIn, evaluateLock, clearFuse]);

  /*
   * Load the lock mode up front so the idle timer below has one to work with
   * before the first background/foreground round trip — and then STAY subscribed.
   *
   * Reading it once was a real bug: the idle timer closes over `lockMode`, so
   * choosing "After 1 minute" in Settings had no effect until the app was next
   * backgrounded or relaunched. Worse, the value it kept was usually the default
   * `immediately`, which has no idle rule at all, so the timer bailed on its first
   * line and the chosen timeout never happened. See subscribeLockMode in appLock.ts.
   */
  useEffect(() => {
    if (!signedIn) return;
    let cancelled = false;
    void readLockMode().then((mode) => {
      if (!cancelled) setLockMode(mode);
    });
    const unsubscribe = subscribeLockMode((mode) => {
      if (!cancelled) setLockMode(mode);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [signedIn]);

  /*
   * What the OS says about biometrics, which is not the same question as whether the
   * customer switched "Biometric unlock" on.
   *
   * The lock screen used to offer biometrics only when the `biometricPreferred`
   * flag was set, so somebody who had enabled quick sign-in or biometric payments —
   * and had Face ID working everywhere else in the app — got a password-only lock
   * screen and no way to use the fingerprint sensor they were already holding.
   *
   * The distinction kept: availability decides whether the OPTION is shown;
   * the preference still decides whether we prompt automatically, because
   * prompting somebody who never asked for it trains them to dismiss dialogs.
   */
  useEffect(() => {
    let cancelled = false;
    void checkBiometricAvailability().then((a) => {
      if (!cancelled) setBiometricAvailable(a.available);
    });
    return () => {
      cancelled = true;
    };
  }, [signedIn, locked]);

  /*
   * The IDLE timeout — this is what makes the "After 1 minute / 3 minutes /
   * 5 minutes" setting mean something.
   *
   * The setting previously governed backgrounding only, so a customer who chose
   * "After 1 minute" and then left the app open on a desk was never locked at
   * all: the policy was only ever consulted on a foreground transition. An
   * unattended handset is the main thing a bank's auto-lock is for, so the same
   * chosen duration now also applies to inactivity while the app is in front.
   *
   * Polled on a fixed 15s tick against a wall-clock timestamp rather than armed
   * as a single long `setTimeout`, because a suspended process does not run
   * timers — a timer-based countdown silently loses the time the phone was
   * asleep, which is the direction that fails OPEN.
   */
  useEffect(() => {
    if (!signedIn || locked || !lockMode) return;
    if (idleLockDelayFor(lockMode) === null) return;

    const tick = setInterval(() => {
      if (isLockSuppressed()) return;
      if (appState.current !== 'active') return;
      if (shouldLockAfterIdle({ mode: lockMode, lastActivityAt: lastActivity.current, now: Date.now() })) {
        // Persist the moment so a kill-and-relaunch cannot shed the lock.
        void markBackgrounded();
        engageLock();
      }
    }, IDLE_CHECK_INTERVAL_MS);
    return () => clearInterval(tick);
  }, [signedIn, locked, lockMode, engageLock]);

  /** Any touch anywhere counts as activity and defers the idle lock. */
  const noteActivity = useCallback(() => {
    lastActivity.current = Date.now();
  }, []);

  const finishUnlock = useCallback(async () => {
    await clearBackgroundedAt();
    /*
     * ── FIN STARTS A NEW CONVERSATION ─────────────────────────────────────────
     *
     * The customer's own lock timeout expired and they have just authenticated again. Reported
     * as: "you know how you set 1 minute, 5 minutes for your phone to lock — so when the time
     * expires and you login again, if you open Fin it should open a new chat session instead of
     * coming into the old one."
     *
     * This is the right trigger, and the two earlier attempts were both aimed at the wrong one.
     * Session expiry never happens here: the session is `rolling: true` with a 7-day maxAge and
     * this gate is a privacy overlay that leaves the cookie valid. A fixed absence threshold was
     * no better — it cannot know the customer set their lock to 5 minutes, so a 30-minute rule
     * simply never fired for them.
     *
     * Hanging it off the lock means it honours the delay they chose in Settings, whatever that is,
     * and it fires on exactly the event they described: a lock that expired and an unlock that
     * followed. The flag is marked when the lock ENGAGES (see `engageLock`) so that a lock which
     * outlives the process still resets on the next launch.
     *
     * Not awaited: unlocking must not wait on the assistant, and `resetFinThread` never throws.
     */
    void resetFinThread();
    // Unlocking IS activity. Without this the idle timer would still be holding a
    // timestamp from before the lock and could re-lock on its very next tick.
    lastActivity.current = Date.now();
    departed.current = false;
    // Re-armed so the NEXT lock marks again. Without this, only the first lock of a process
    // would ever start a new conversation.
    markedFreshThread.current = false;
    setLocked(false);
    setPassword('');
    setError(null);
    setShowPasswordEntry(false);
  }, [resetFinThread]);

  const tryBiometric = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const outcome = await biometricUnlock();
      if (outcome.unlocked) {
        await finishUnlock();
        return;
      }
      // Every non-success routes to the password, which is the only path that
      // works on hardware without biometrics.
      setShowPasswordEntry(true);
      if (outcome.reason === 'unavailable') {
        setError('Biometrics are not available on this device. Enter your password.');
      } else if (outcome.reason === 'lockout') {
        setError('Too many biometric attempts. Enter your password.');
      } else if (outcome.reason !== 'cancelled') {
        setError('We could not verify you. Enter your password.');
      }
    } finally {
      setBusy(false);
    }
  }, [biometricUnlock, finishUnlock]);

  /*
   * Offer the biometric prompt automatically, once, when the lock appears —
   * but only when the customer actually opted in. Prompting somebody who never
   * enabled it trains them to dismiss a dialog they did not ask for.
   */
  useEffect(() => {
    if (!locked || biometricAttempted || busy) return;
    if (!biometricEnabled || Platform.OS === 'web') {
      setShowPasswordEntry(true);
      setBiometricAttempted(true);
      return;
    }
    setBiometricAttempted(true);
    void tryBiometric();
  }, [locked, biometricAttempted, busy, biometricEnabled, tryBiometric]);

  const submitPassword = useCallback(async () => {
    if (!password.trim()) {
      setError('Enter your password.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await unlockWithPassword(password);
      if (result.unlocked) {
        await finishUnlock();
        return;
      }
      /*
       * The session died while locked. The customer cannot unlock their way out
       * of this — they have to sign in again — so we clear the lock and send
       * them to login rather than leaving them on a screen that can never
       * succeed.
       */
      if (result.sessionExpired) {
        await clearBackgroundedAt();
        setLocked(false);
        await logout();
        router.replace('/(auth)/login');
        return;
      }
      setError(
        result.attemptsRemaining !== undefined
          ? `${result.message ?? 'Incorrect password.'} ${result.attemptsRemaining} attempt${result.attemptsRemaining === 1 ? '' : 's'} left.`
          : (result.message ?? 'Incorrect password.'),
      );
    } finally {
      setBusy(false);
    }
  }, [password, unlockWithPassword, finishUnlock, logout]);

  /*
   * Identity shown on the lock screen — derived exactly as web's version derives it,
   * so the two screens cannot disagree about what they call the customer.
   */
  const firstName = user?.firstName || 'there';
  /**
   * Masked email, so the customer can confirm WHICH account they are unlocking
   * without the address being readable over someone's shoulder. Same regex as web,
   * and the same format used on the signup screen.
   */
  const maskedEmail =
    typeof user?.email === 'string' ? user.email.replace(/(.{2}).+(@.+)/, '$1***$2') : null;

  return (
    /*
      `onTouchStart` rather than a responder claim: it observes the touch as it
      bubbles and never becomes the responder, so scrolling, taps and gestures in
      the app below behave exactly as they did. Claiming the responder here would
      swallow the first touch of every interaction.
    */
    <View style={styles.flex} onTouchStart={noteActivity}>
      {children}

      {locked && (
        /*
          Rendered OVER the app rather than instead of it, so unlocking does not
          remount the whole tree and lose the customer's place. The overlay is
          opaque and covers everything, so nothing underneath is readable.
        */
        <View
          style={[
            styles.overlay,
            { backgroundColor: colors.background, paddingTop: insets.top + 40, paddingBottom: insets.bottom + 24 },
          ]}
          accessibilityViewIsModal
        >
          <View style={styles.lockBody}>
            {/*
              Identity first, matching web's lock screen exactly.

              This used to be a generic padlock above "PulsePay is locked". The padlock
              said "this is a security screen", which the customer can already see;
              their own face and name say "this is YOUR account", which is the thing
              actually worth confirming before typing a password into a full-screen
              overlay that appeared unprompted. Web made that change; mobile did not,
              so the two lock screens told the customer different amounts about what
              they were unlocking.
            */}
            <Avatar url={user?.profileImageUrl} size={72} fallback={initials(user ?? {})} radius={36} />

            <Text style={[styles.lockWelcome, { color: colors.mutedForeground }]}>Welcome Back</Text>
            <Text style={[styles.lockTitle, { color: colors.foreground }]}>{firstName}</Text>

            {/*
              Which account this is, with a way to change it.

              The pencil signs out rather than editing anything — on a re-auth screen
              "use a different account" IS signing out, and pretending the field is
              editable would misrepresent what the button does. Same reasoning, and
              same masking format, as web.
            */}
            {maskedEmail ? (
              <TouchableOpacity
                style={[styles.emailChip, { backgroundColor: colors.muted }]}
                onPress={() => void logout()}
                accessibilityRole="button"
                accessibilityLabel={`Signed in as ${maskedEmail}. Sign out and use a different account.`}
              >
                <Text style={[styles.emailChipText, { color: colors.foreground }]}>{maskedEmail}</Text>
                <View style={[styles.emailChipDivider, { backgroundColor: colors.border }]} />
                <Feather name="edit-2" size={12.5} color={colors.mutedForeground} />
              </TouchableOpacity>
            ) : null}

            {busy && !showPasswordEntry ? (
              <ActivityIndicator style={{ marginTop: 24 }} color={colors.primary} />
            ) : null}

            {error ? <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text> : null}

            {showPasswordEntry && (
              <View style={styles.form}>
                <Text style={[styles.inputLabel, { color: colors.foreground }]}>Password</Text>
                <View style={styles.inputWrap}>
                  <TextInput
                    value={password}
                    onChangeText={(t) => {
                      setPassword(t);
                      setError(null);
                    }}
                    secureTextEntry={!showPassword}
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete="current-password"
                    placeholder="Enter your password"
                    placeholderTextColor={colors.mutedForeground}
                    style={[
                      styles.input,
                      { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground },
                    ]}
                    onSubmitEditing={() => void submitPassword()}
                    returnKeyType="go"
                  />
                  {/*
                    Reveal toggle, which web has and mobile did not.

                    It matters more on a phone than on a desktop: the keyboard is
                    small, autocorrect is off for password fields, and a customer who
                    cannot see what they typed spends their remaining attempts finding
                    out. The server locks re-auth after enough wrong ones.
                  */}
                  <TouchableOpacity
                    style={styles.eyeBtn}
                    onPress={() => setShowPassword((v) => !v)}
                    accessibilityRole="button"
                    accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
                    hitSlop={10}
                  >
                    <Feather
                      name={showPassword ? 'eye-off' : 'eye'}
                      size={17}
                      color={colors.mutedForeground}
                    />
                  </TouchableOpacity>
                </View>

                {/*
                  A locked-out customer needs this, and mobile had no route to it.

                  After enough wrong attempts the server refuses re-auth entirely, and
                  the only thing on screen was "Sign out" — which drops the session
                  without telling them that resetting the password is the way back in.
                  Web added this link for exactly that reason.
                */}
                <TouchableOpacity
                  style={styles.resetRow}
                  onPress={() => {
                    void logout().then(() => router.replace('/(auth)/forgot-password'));
                  }}
                  accessibilityRole="button"
                >
                  <Text style={[styles.resetText, { color: colors.primary }]}>Reset password</Text>
                </TouchableOpacity>

                <Button
                  title="Unlock"
                  onPress={() => void submitPassword()}
                  loading={busy}
                  disabled={!password.trim()}
                />
              </View>
            )}

            {/*
              Biometrics — offered when the customer has ENABLED biometric unlock
              AND the device can actually do it.

              This was `biometricAvailable || biometricEnabled`, which is not the
              condition the comment claimed: `||` means the button appeared, and
              worked, purely because the handset had a fingerprint enrolled — even
              for a customer who had deliberately left biometric unlock switched
              off. On a shared or family phone that is somebody else's fingerprint
              opening an account whose owner asked for password-only. A setting that
              is ignored is worse than one that does not exist.

              `&&` keeps the useful half of the original intent: a cancelled prompt
              is still not a one-way trip to the keyboard, because the button stays
              on screen for anyone who opted in.
            */}
            {biometricEnabled && biometricAvailable && Platform.OS !== 'web' && (
              <TouchableOpacity
                style={styles.bioRetry}
                onPress={() => void tryBiometric()}
                disabled={busy}
                accessibilityRole="button"
              >
                <Feather name="unlock" size={15} color={colors.primary} />
                <Text style={[styles.bioRetryText, { color: colors.primary }]}>Use biometrics</Text>
              </TouchableOpacity>
            )}

            {!showPasswordEntry && !busy && (
              <TouchableOpacity onPress={() => setShowPasswordEntry(true)} accessibilityRole="button">
                <Text style={[styles.bioRetryText, { color: colors.mutedForeground }]}>Use password instead</Text>
              </TouchableOpacity>
            )}
          </View>

          {/* Sign out — with the icon web has, so the two read as the same product. */}
          <TouchableOpacity
            style={styles.signOutRow}
            onPress={async () => {
              await clearBackgroundedAt();
              setLocked(false);
              await logout();
              router.replace('/(auth)/login');
            }}
            accessibilityRole="button"
          >
            <Feather name="log-out" size={15} color={colors.mutedForeground} />
            <Text style={[styles.signOut, { color: colors.mutedForeground }]}>Sign out</Text>
          </TouchableOpacity>

          <Text style={[styles.securedFooter, { color: colors.mutedForeground }]}>PulsePay · Secured</Text>
        </View>
      )}

      {/* A brief opaque cover while the policy is still being read, so a balance
          cannot flash on screen before the lock decides it should be hidden. */}
      {checking && !locked && (
        <View style={[styles.overlay, styles.checking, { backgroundColor: colors.background }]}>
          <ActivityIndicator color={colors.primary} />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    paddingHorizontal: 28,
    justifyContent: 'space-between',
    alignItems: 'center',
    zIndex: 1000,
  },
  checking: { justifyContent: 'center' },
  /*
    Sized and spaced to match web's lock screen: a 72px round avatar, "Welcome Back"
    at 14, the first name at 24 bold, then the email chip. Web caps its column at
    `max-w-sm` (384px), which is wider than most phones, so full width is the
    equivalent — no fixed pixel widths, per the cross-platform layout rules.
  */
  lockBody: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 6, width: '100%' },
  lockWelcome: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, marginTop: 14 },
  lockTitle: { fontFamily: 'Outfit_700Bold', fontSize: 24 },
  emailChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 14,
    paddingRight: 10,
    height: 32,
    borderRadius: 16,
    marginTop: 10,
  },
  emailChipText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  emailChipDivider: { width: 1, height: 14 },
  inputWrap: { position: 'relative', justifyContent: 'center' },
  eyeBtn: { position: 'absolute', right: 12, padding: 4 },
  resetRow: { alignSelf: 'flex-end' },
  resetText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  signOutRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 },
  securedFooter: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 20, opacity: 0.6 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, textAlign: 'center', marginTop: 10 },
  form: { width: '100%', gap: 10, marginTop: 18 },
  inputLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  input: {
    borderWidth: 1.5,
    borderRadius: 12,
    paddingHorizontal: 14,
    height: 48,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 15,
  },
  bioRetry: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 18 },
  bioRetryText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, marginTop: 10 },
  signOut: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
});
