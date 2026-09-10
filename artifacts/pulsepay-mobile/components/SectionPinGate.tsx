import React, { useState } from 'react';
import { View } from 'react-native';
import { useAuth } from '@/context/AuthContext';
import { useCardSession } from '@/context/CardSessionContext';
import { PinStepUp } from '@/components/PinStepUp';
import { api } from '@/lib/api';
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

  // Per-prompt UI only. These are about THIS attempt and are meant to reset between visits.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);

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
      }>('/api/pin/verify', { pin });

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
        setError(
          'Too many incorrect attempts. Your PIN is locked for 24 hours — card details stay hidden until then.',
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
  if (!hasPin || unlocked) return <>{children}</>;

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
        title={title}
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
      />
    </View>
  );
}
