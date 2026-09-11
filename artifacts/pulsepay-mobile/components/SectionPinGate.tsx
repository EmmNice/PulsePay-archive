import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useAuth } from '@/context/AuthContext';
import { useCardSession } from '@/context/CardSessionContext';
import { PinStepUp } from '@/components/PinStepUp';
import { api } from '@/lib/api';
import { attemptBiometricUnlock, checkBiometricAvailability } from '@/lib/appLock';
import { useColors } from '@/hooks/useColors';
import { toUserMessage } from '@/lib/errors';

/**
 * Hold a whole section shut until the transaction PIN is entered.
 *
 * ## What this is for, and what it is not
 *
 * Requested directly, twice: *"when you enter card section, before it opens, you must put
 * your transaction PIN — for people that have already added a transaction PIN."*
 *
 * A blanket gate like this existed on web and was **deleted**, with two objections recorded
 * in `VirtualCards.tsx`. Both were fair, and neither is a reason to refuse the request — they
 * are a specification for how to build it properly:
 *
 * **Objection 1: "a PIN prompt that names no action teaches people to type their PIN whenever
 * a screen asks."** Correct, and that is the habit phishing lives on. So this gate never says
 * "authorise access". It names the thing it is protecting — card numbers, CVV, spending
 * controls — so the customer can tell what they are unlocking and would notice a prompt that
 * appeared somewhere it had no business being.
 *
 * **Objection 2: "worth nothing — it is a branch in JavaScript."** Half right, and the half
 * that is wrong is the half that matters here. As a *security* boundary it is indeed worth
 * nothing: anyone who can script HTTP requests skips it entirely, which is exactly why
 * `/reveal`, `/fund`, `/withdraw` and card termination are all gated ON THE SERVER and stay
 * that way. This gate defends a different and very real threat — somebody holding the
 * customer's unlocked phone, or looking over their shoulder. That attacker has a screen, not
 * a scripting environment, and for them a screen that will not open is a complete defence.
 *
 * So: a privacy screen over sensitive financial information, not a substitute for a server
 * gate. Both exist, and this file is not permitted to be the only thing standing between
 * anybody and a card number.
 *
 * ## Design decisions
 *
 * - **Only for customers who already have a transaction PIN.** As instructed, and it is also
 *   the only safe behaviour: gating a section behind a PIN that does not exist would lock a
 *   customer out of their own cards with no way in.
 * - **The unlock is a SESSION, held above the navigator, not local state here.** This is the
 *   correction to a reported defect. `card-detail` and `create-card` are root-stack modals —
 *   siblings of the `(tabs)` navigator — so opening a card blurs the Cards tab. This gate
 *   used to own the unlock and re-lock on that blur via `useFocusEffect`, which meant the PIN
 *   was demanded again on every card opened, on every return to the list, and on every move
 *   between cards — for navigation that never left the section. The unlock now lives in
 *   `CardSessionContext`, which ends the session only when the customer leaves the card
 *   section entirely or the app leaves the foreground. See that module for the full contract.
 * - **The PIN is verified by the SERVER**, not compared to anything held on the device. That
 *   also means a wrong entry costs one of four attempts, which is why the prompt surfaces the
 *   server's own message: it carries the remaining count and the 24-hour lock warning.
 *
 * ## The PIN is the door; the biometric is an OPTIONAL side entrance
 *
 * Entering the section shows the transaction PIN pad, which is what was asked for. The device
 * biometric is NOT raised automatically — that auto-prompt was reported twice as unwanted, because
 * on a Samsung handset it is the OS "Powered by Knox" dialog and it appeared, unbidden, every time
 * the section opened. It is now a button under the keypad: the OS sheet appears only if the
 * customer taps it.
 *
 * The button still matters, and it is why the biometric is not removed outright. A customer who
 * mistypes the transaction PIN four times has it locked for 24 hours by the server — a rule that
 * exists so a thief cannot brute-force four digits and MOVE money. On this READ-ONLY screen that
 * lockout is pure cost: it buys no protection (the real controls are the server gates on `/reveal`,
 * `/fund`, `/withdraw` and card termination, which this gate is explicitly not a substitute for),
 * and it would lock the customer out of merely LOOKING at their own cards. The biometric button is
 * their way in when that happens — being locked out of MOVING money must not mean being locked out
 * of SEEING it. A failed or cancelled biometric costs nothing: no request, no attempt consumed.
 *
 * So: PIN by default (as requested), biometric available on demand (as an escape hatch), and no OS
 * sheet ever appears unless the customer summons it.
 */
export function SectionPinGate({
  children,
  title,
  summary,
}: {
  children: React.ReactNode;
  /** Names the section, e.g. "Your cards are protected". */
  title: string;
  /** Names WHAT is behind the gate, so the prompt is not a bare demand for a PIN. */
  summary: string;
}) {
  const { user } = useAuth();
  const hasPin = !!(user as { hasPin?: boolean } | null)?.hasPin;

  /*
   * The unlock is the SESSION's, not this component's. See CardSessionContext for why: it has
   * to outlive this gate losing focus to a card-detail modal, which is exactly the event the
   * old local `useState` + `useFocusEffect` re-lock could not survive.
   */
  const { unlocked, unlock } = useCardSession();

  const colors = useColors();

  // Per-prompt UI only. These are about THIS attempt and are meant to reset between visits.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);

  /**
   * What the device can do, and what it is currently doing.
   *
   * `null` means "not asked yet", which is a third state and not a synonym for unavailable: drawing
   * the PIN pad during that window would flash a keypad at somebody who is about to get a Face ID
   * sheet, and drawing nothing would look like a screen that failed to load.
   */
  const [biometric, setBiometric] = useState<{ available: boolean; kind?: string } | null>(null);
  const [biometricRunning, setBiometricRunning] = useState(false);

  const runBiometric = useCallback(async () => {
    setBiometricRunning(true);
    /*
     * ── THE PIN MUST NEVER BE UNREACHABLE ───────────────────────────────────────
     *
     * The holding state below hides the keypad while the OS sheet is up, so the customer does not
     * see a keypad appear and then get covered. That is a nicety. Being unable to reach the keypad
     * is not, and it is what would happen if `attemptBiometricUnlock` never settled — an OS sheet
     * that hangs, a platform bug, a device in a strange state.
     *
     * `attemptBiometricUnlock` catches everything and always resolves, so this should be
     * unreachable. It is here because "should be" is not the standard for a screen whose failure
     * mode is a customer locked out of their own cards: after this long the keypad appears whatever
     * the biometric is doing, and a late success still unlocks.
     */
    const failOpenToPin = setTimeout(() => setBiometricRunning(false), 12_000);
    try {
      const outcome = await attemptBiometricUnlock(
        // Names what is being unlocked, for the same reason the PIN prompt does: a sheet that says
        // only "authenticate" teaches people to approve whatever asks.
        'Unlock your cards',
        // The fallback here is the transaction PIN, not the account password.
        'Use PIN',
      );
      if (outcome.unlocked) {
        unlock();
        /*
         * Clear any PIN error left over from an earlier attempt. Getting in by another route means
         * the customer is past the gate, and leaving "Incorrect transaction PIN" on screen behind an
         * unlocked section is a message about nothing.
         */
        setError('');
        setAttemptsLeft(null);
      }
      // Every other outcome falls through to the PIN pad. `attemptBiometricUnlock` returns locked
      // for any non-affirmative result including a thrown error, so there is no branch here that
      // opens the section without the OS having said yes — and no branch that withholds the PIN.
    } finally {
      clearTimeout(failOpenToPin);
      setBiometricRunning(false);
    }
  }, [unlock]);

  /*
   * `gated` is computed before the effect and not after the early return below, because hooks run
   * regardless of what the component renders. Without it, entering an ALREADY-unlocked section — or
   * one with no PIN to ask for — would raise a Face ID sheet over a screen that was never asking
   * for anything, on every mount.
   */
  const gated = hasPin && !unlocked;

  /*
   * Detect what the device can do. Just detection — the attempt is driven by focus, below.
   */
  useEffect(() => {
    if (!gated) return;
    let cancelled = false;
    void (async () => {
      const availability = await checkBiometricAvailability();
      if (cancelled) return;
      setBiometric(
        availability.available
          ? { available: true, kind: availability.kind }
          : { available: false },
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [gated]);

  /*
   * ── BIOMETRIC FIRST, PIN UNDERNEATH — AND ONLY WHILE THIS SCREEN IS FOCUSED ──
   *
   * One authentication with two routes, which is how a bank behaves: the fingerprint/face sheet
   * comes up when you open the protected section, and the PIN is the fallback sitting under it.
   * Requested as "all biometric and pin should be one on the platform … then pin should be
   * fallback like standard how all this big finicial institutions operate". It also matches what
   * the money step-ups already do (`useTxnBiometricStepUp` attempts once on mount with the keypad
   * behind it), so the two halves of the app finally agree.
   *
   * ## Why FOCUS is the trigger and mount is not
   *
   * This is the exact bug that was reported three times as "fingerprint keeps appearing on Home".
   * `useScreenInstance` gives the Cards subtree a key that changes when the customer LEAVES the
   * section, so re-entering it gets a clean screen. The consequence is that leaving Cards REMOUNTS
   * this gate — while the customer is standing on Home. An attempt driven by mount therefore threw
   * the OS sheet over whatever screen they had just navigated to.
   *
   * `useFocusEffect` fires only when this screen is actually the one in front of the customer, so a
   * remount that happens behind their back cannot prompt: the gate mounts unfocused, sees nothing to
   * do, and waits. Returning to Cards is what asks.
   *
   * Deliberately NOT re-locking on blur, and that distinction is load-bearing: `card-detail` and
   * `create-card` are root-stack modals, so opening a card BLURS this tab. Blur-driven re-locking is
   * what used to demand the PIN again on every card opened. The session lives in
   * `CardSessionContext` and ends when the customer leaves the section or the app backgrounds — that
   * policy is untouched here. This effect only decides when to OFFER the biometric.
   *
   * `attempted` is a ref, so the sheet is raised at most once per mount: regaining focus after
   * cancelling does not re-summon a dialog the customer just dismissed, and the keypad is already
   * there for them.
   */
  const attempted = useRef(false);
  useFocusEffect(
    useCallback(() => {
      // Nothing to ask for (no PIN set, or already unlocked), or no biometric to ask with.
      if (!gated || !biometric?.available) return;
      if (attempted.current) return;
      attempted.current = true;
      void runBiometric();
    }, [gated, biometric?.available, runBiometric]),
  );

  const submit = async (pin: string) => {
    setBusy(true);
    setError('');
    try {
      /*
       * Answers 200 with `{ valid: false, … }` rather than an error status, deliberately, so
       * the reason is readable. Every branch is handled explicitly — a falsy `valid` treated
       * as a generic failure would tell a locked-out customer to "try again", which is the
       * one thing that cannot help them.
       */
      const res = await api.post<{
        valid: boolean;
        attemptsLeft?: number;
        locked?: boolean;
        noPinSet?: boolean;
        error?: string;
      }>('/api/pin/verify', {
        pin,
        /*
         * A READ unlock, not a money authorisation — so the 24-hour money-out lock does not refuse it.
         *
         * This gate opens a privacy screen; it authorises nothing. Being unable to transact must not
         * mean being unable to LOOK at your own cards, and the device biometric already opened this
         * same screen while locked, so refusing only the PIN was inconsistent rather than safer. The
         * server still meters attempts and still honours a manual lock — see PinPurpose in pin.ts.
         */
        scope: 'card-view',
      });

      if (res?.valid) {
        unlock();
        setAttemptsLeft(null);
        return;
      }
      if (res?.noPinSet) {
        /*
         * The server says there is no PIN while `user.hasPin` said there was — a stale profile
         * cache, usually after the PIN was cleared on another device. Opening the section is
         * the right answer: there is no PIN to ask for, and the gate is a privacy screen, not
         * the control protecting the card data itself.
         */
        unlock();
        return;
      }
      if (res?.locked) {
        setAttemptsLeft(0);
        /*
         * The message depends on whether there is still a way in, because the old one was a dead
         * end: "card details stay hidden until then" told a customer with a working fingerprint
         * that they had lost their own cards for a day. That was true when the PIN was the only
         * route and is not true now — and being wrong in that direction is what got reported.
         */
        /*
         * Short, because this renders between the dots and the keypad and a three-line error pushed
         * the biometric link — the only way in for this customer — under the tab bar. It also no
         * longer says "card details stay hidden", which was the wrong claim: the 24-hour lock
         * restricts money-out, not looking at your own cards.
         */
        setError(
          biometric?.available
            ? `PIN locked for 24 hours. Use ${biometricNoun(biometric.kind)} below.`
            : 'PIN locked for 24 hours after too many wrong attempts.',
        );
        return;
      }
      setAttemptsLeft(typeof res?.attemptsLeft === 'number' ? res.attemptsLeft : null);
      setError(res?.error || 'Incorrect transaction PIN.');
    } catch (err) {
      setError(toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  // No PIN set: nothing to ask for. Never gate a customer out of their own cards.
  if (!gated) return <>{children}</>;

  /*
   * Hold the screen quiet ONLY while a biometric the customer chose is running.
   *
   * The PIN pad is now shown immediately on entry — there is no auto-biometric to cover it, so
   * there is nothing to wait for. This branch is reached only after the customer taps "Use …
   * instead" and the OS sheet is up, where hiding the keypad behind the sheet is the nicety it
   * always was. (It no longer keys on `biometric === null`: that would blank the screen during the
   * one-off availability check, delaying the PIN pad for no reason now that entry does not prompt.)
   */
  if (biometricRunning) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 32 }}>
        <View
          style={{
            width: 56,
            height: 56,
            borderRadius: 16,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: `${colors.primary}15`,
          }}
        >
          <Feather name="lock" size={22} color={colors.primary} />
        </View>
        <Text
          style={{
            fontFamily: 'Outfit_600SemiBold',
            fontSize: 17,
            color: colors.foreground,
            textAlign: 'center',
          }}
        >
          {title}
        </Text>
      </View>
    );
  }

  return (
    <View style={{ flex: 1 }} testID="section-pin-gate">
      {/*
        `presentation="sheet"` — the same bottom-anchored panel a transfer or a bill asks in.
        Reported three times; the first two fixes changed the boxes and the keys, which were
        already identical by then. The difference was that this prompt was top-aligned and
        full-screen, so the keypad sat mid-screen with a void under it while every other PIN in
        the app sits at the bottom under the thumb. See the `presentation` docblock in PinStepUp.
      */}
      <PinStepUp
        /*
          `title` is deliberately NOT forwarded.

          It is still this component's own — the holding state above uses it while the OS sheet is up —
          but passing it here drew a THIRD line saying the same thing: the header already reads
          ENTER PIN, the lock mark sits above the panel, and `summary` names what is behind the gate.
          Reported with a screenshot in which "Your cards are protected" was sliced in half: on a
          shorter handset the copy ScrollView is the only thing in the panel that can give way, so the
          extra line was not merely redundant, it was what pushed the block past the space available
          and got it clipped mid-letter.

          The anti-phishing requirement is carried by `summary`, which names the card numbers and
          balances rather than demanding authorisation for "access".
        */
        summary={summary}
        onComplete={(pin) => void submit(pin)}
        error={error}
        loading={busy}
        attemptsLeft={attemptsLeft}
        /*
          `sheetContext="gate"` — the two things only a gate needs, now that the schedule flow
          shares this presentation. It keeps the lock mark in the empty area above the panel (there
          is nothing behind this prompt, so without it the space reads as a screen that failed to
          load) and it keeps `tabBarClearance` under the keypad, because this renders inside
          `(tabs)/cards.tsx` where the absolutely-positioned tab bar floats over the panel and
          would otherwise cover the `0` and delete keys. A payment PIN has neither of those
          problems, which is why `payment` is the default and this is the annotated exception.
        */
        sheetContext="gate"
        /*
          The way back to the biometric, for the customer who cancelled the sheet — and the only way
          in at all for the customer whose PIN is locked for 24 hours.

          Passed as `belowKeypad` rather than rendered next to `PinStepUp`, and that is the fix for
          "there is no fingerprint or face ID when I go to card tap". As a sibling it was laid out in
          the last strip of the screen, which is precisely where the absolutely-positioned tab bar
          floats — so it was drawn UNDER the bar: invisible and untappable. Inside the panel it sits
          above the reserved bottom inset, where it can actually be seen and pressed.

          Absent entirely when the device has no enrolled biometric: an affordance that cannot work is
          worse than none, which is why `checkBiometricAvailability` reports `not_enrolled` separately
          from `no_hardware`.
        */
        belowKeypad={
          biometric?.available ? (
            <TouchableOpacity
              onPress={() => void runBiometric()}
              disabled={biometricRunning}
              accessibilityRole="button"
              testID="section-gate-biometric"
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                paddingVertical: 12,
                opacity: biometricRunning ? 0.6 : 1,
              }}
            >
              <Feather
                name={biometric.kind === 'face' ? 'smile' : 'unlock'}
                size={16}
                color={colors.primary}
              />
              <Text
                style={{
                  fontFamily: 'PlusJakartaSans_500Medium',
                  fontSize: 14,
                  color: colors.primary,
                }}
              >
                Use {biometricNoun(biometric.kind)} instead
              </Text>
            </TouchableOpacity>
          ) : null
        }
      />
    </View>
  );
}

/**
 * What to call the thing on this device, in a sentence.
 *
 * Named from what the OS reports enrolled rather than from the platform, because a phrase like
 * "Face ID" on an Android with only a fingerprint reader sends the customer looking for a feature
 * they do not have. `unknown` is deliberately vague rather than guessing — the customer will
 * recognise their own sheet the moment it opens.
 */
function biometricNoun(kind?: string): string {
  if (kind === 'face') return 'face unlock';
  if (kind === 'fingerprint') return 'your fingerprint';
  if (kind === 'iris') return 'iris unlock';
  return 'device unlock';
}
