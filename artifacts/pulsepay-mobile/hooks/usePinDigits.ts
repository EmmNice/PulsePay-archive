import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * The digits of a PIN prompt, and the one rule about when they get cleared.
 *
 * ## Why this is a hook and not four copies
 *
 * `PinKeypad` is controlled: it draws the boxes and refuses input at `PIN_LENGTH`, and the
 * CALLER owns the digits, because the caller is the one that knows a request came back. That
 * ownership carries a rule with it — a rejected PIN must empty the boxes — and the rule is
 * subtle enough that it has been got wrong three times and reported as a frozen app twice.
 *
 * The wrong version is `useEffect(() => { if (error) setPin(''); }, [error])`. It clears only
 * when the error STRING changes, and for a wrong PIN it does not: `describePinOutcome` resolves
 * `WRONG_PIN` through `CODE_MESSAGES`, which is one constant sentence on every attempt. So the
 * SECOND consecutive wrong PIN re-renders with the identical string, the effect does not run,
 * `pin` stays four digits long, and the keypad refuses further input. Four filled boxes, every
 * key press inert, and nothing on screen hinting that four presses of delete are the way out.
 * Indistinguishable from a hung app, which is how it gets reported.
 *
 * `CheckoutSheet` was fixed for it, then `PinStepUp` was found to have inherited it verbatim,
 * and `PinSheet` still had it — so enabling face unlock had the dead end while paying for
 * airtime did not. Three implementations of one rule, fixed one report at a time. Two of them
 * worked only by accident: `PinPad` was correct because its dependency array happened to also
 * carry `loading`, and `broadband.tsx` never locked up because it was the only screen that
 * appended "2 tries left" and so changed its message each time.
 *
 * A rule that has to be re-derived per caller is a rule that will be wrong in a caller. There
 * is now one implementation, and adding a fifth PIN prompt gets it without knowing any of this.
 *
 * ## Keyed on the ATTEMPT
 *
 * `busy` rising marks a new attempt; the first render after it falls with an error still set is
 * that attempt failing. Keyed on an observable fact rather than on copy, so it cannot be broken
 * by editing a sentence. The ref starts `false` so an error raised with no request going out —
 * a client-side guard, say — still clears.
 *
 * ## Load-bearing for the feedback, not tidy-up
 *
 * Clearing is also what TRIGGERS the shake and the error buzz: `PinKeypad` recognises a
 * rejection as a full PIN collapsing to an empty one while an error shows. So a caller that
 * skips this loses the animation and the haptic as well as the retry.
 */
export function usePinDigits({
  /** True while the attempt is in flight — `loading`, `processing`, `busy`, whatever it is called. */
  busy,
  error,
}: {
  busy?: boolean;
  error?: string;
}) {
  const [pin, setPin] = useState('');
  const handledFailure = useRef(false);

  useEffect(() => {
    if (busy) handledFailure.current = false;
  }, [busy]);

  useEffect(() => {
    if (busy || !error || handledFailure.current) return;
    handledFailure.current = true;
    setPin('');
  }, [busy, error]);

  /**
   * Clear the digits AND re-arm, for a prompt that is being opened or closed.
   *
   * Distinct from the rejection path on purpose: without re-arming, a failure handled just
   * before dismissal would suppress the reaction to the next one, so a sheet reopened after a
   * wrong PIN would take a second wrong PIN in silence.
   */
  const reset = useCallback(() => {
    setPin('');
    handledFailure.current = false;
  }, []);

  return { pin, setPin, reset };
}
