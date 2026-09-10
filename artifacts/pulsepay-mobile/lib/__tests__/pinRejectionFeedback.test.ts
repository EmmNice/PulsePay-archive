/**
 * A rejected PIN must be retryable, on the second attempt as much as the first.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The dead end
 *
 * `CheckoutSheet` emptied its PIN boxes from `useEffect(..., [error])`. For a wrong PIN the
 * error string does not change: `describePinOutcome` resolves `WRONG_PIN` through `CODE_MESSAGES`,
 * which is one constant sentence.
 *
 * So the second consecutive wrong PIN re-rendered with the identical string, the effect did not
 * run, `pin` stayed four digits long — and `handleKey` refuses input at `PIN_LENGTH`. Four filled
 * boxes, every key press inert, nothing on screen suggesting that four presses of the delete key
 * were the way out. Indistinguishable from a frozen sheet.
 *
 * ## Two near misses that prove the mechanism
 *
 *   - `PinPad` had the same `if (error) setPin('')` shape and did NOT have the bug, because its
 *     dependency array also carried `loading`, which changes on every attempt.
 *   - `broadband.tsx` was the only bill screen that appended "2 tries left" to the sentence, so
 *     its message differed each time — and broadband was the only one that never locked up.
 *
 * Both worked by accident. The fix keys on the attempt itself so neither accident is load-bearing.
 *
 * ## And the copy that was never checked
 *
 * The rule was then written a third time, in `PinSheet`, in the broken `[error]` form — so enabling
 * face unlock had the dead end while paying for airtime did not. It survived because the assertions
 * below named the two files that had been REPORTED rather than the rule, and no test had ever looked
 * at the third. It now lives once, in `hooks/usePinDigits.ts`, and these tests enumerate every
 * prompt that consumes it.
 *
 * ## And a haptic that lied
 *
 * A Success notification fired on the fourth keystroke — before the request was sent, before the
 * PIN was checked. A wrong PIN produced the same confirming buzz as a completed payment, on the
 * one channel that reaches a customer who is not looking at the screen.
 */
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * From `errors.ts`, not `pinOutcome.ts`. The latter imports `ApiError` and so reaches React
 * Native, whose Flow-typed source the runner cannot parse — which is exactly why `errors.ts` is
 * kept free of those imports and why the copy helper lives there.
 */
import { pinErrorText } from '../errors';

const MOBILE = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), 'utf8');
/** Code only. These assertions must not be satisfied by a comment describing the old bug. */
const code = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');

const SHEET = code('components/CheckoutSheet.tsx');
/** The shared keypad, which owns key handling and its haptics for every prompt. */
const KEYPAD = code('components/PinKeypad.tsx');

/** The one implementation of the clear-on-rejection rule, lifted out of the four copies. */
const HOOK = code('hooks/usePinDigits.ts');

describe('the rule reacts to the attempt, not to the wording', () => {
  it('does not clear the PIN from an effect that watches only the message', () => {
    /*
     * The precise shape of the bug. A dependency array of `[error]` alone cannot distinguish
     * "same failure again" from "no new failure", and for a wrong PIN those are the same string.
     */
    expect(HOOK).not.toMatch(/if \(error\) setPin\(''\);\s*\}, \[error\]\)/);
  });

  it('watches the in-flight flag alongside the message', () => {
    // `busy` rising is what marks a new attempt; its fall with an error present is a failure.
    expect(HOOK).toMatch(/\}, \[busy, error\]\)/);
  });

  it('guards on a ref so one attempt produces exactly one reaction', () => {
    expect(HOOK).toMatch(/handledFailure/);
    expect(HOOK).toMatch(/handledFailure\.current = true;/);
    // Rearmed when a new attempt starts, otherwise only the first failure per mount would react.
    expect(HOOK).toMatch(/if \(busy\) handledFailure\.current = false;/);
  });

  it('empties the boxes on failure, which is what the keypad reacts to', () => {
    const effect = HOOK.slice(
      HOOK.indexOf('if (busy || !error || handledFailure.current) return;'),
    ).slice(0, 400);
    expect(effect).toMatch(/setPin\(''\)/);
  });

  it('re-arms on an explicit reset, so a reopened prompt still reacts', () => {
    /*
     * `CheckoutSheet` needs this on dismissal: without re-arming, a failure handled just before the
     * sheet closed would suppress the reaction to the next one, and a sheet reopened after a wrong
     * PIN would take a second wrong PIN in silence.
     */
    const reset = HOOK.slice(HOOK.indexOf('const reset = useCallback('));
    expect(reset).not.toBe('');
    expect(reset.slice(0, 200)).toMatch(/setPin\(''\)/);
    expect(reset.slice(0, 200)).toMatch(/handledFailure\.current = false;/);
    expect(code('components/CheckoutSheet.tsx')).toMatch(/if \(!visible\)/);
  });

  it('is the only implementation, so no prompt can carry a stale variant', () => {
    /*
     * The property that replaces "these two files look alike". Three copies existed, one of them
     * (`PinSheet`) was wrong, and the wrong one was the one no assertion had ever looked at.
     */
    for (const rel of [
      'components/CheckoutSheet.tsx',
      'components/PinStepUp.tsx',
      'components/PinSheet.tsx',
      'components/PinPad.tsx',
    ] as const) {
      expect(code(rel), `${rel} re-implements the rejection guard`).not.toMatch(/handledFailure/);
      expect(code(rel), `${rel} does not use the shared rule`).toMatch(/usePinDigits\(\{/);
    }
  });

  it('does not buzz as well as the keypad, because one rejection is one buzz', () => {
    /*
     * The Error notification used to fire here AND in `PinKeypad`, which buzzed twice for a single
     * wrong PIN once the sheet started using the shared keypad. The keypad is the right owner: it is
     * the thing that shakes, and the buzz belongs with the animation rather than beside it.
     */
    expect(SHEET).not.toMatch(/NotificationFeedbackType\.Error/);
    expect(KEYPAD).toMatch(/NotificationFeedbackType\.Error/);
  });
});

describe('the keypad reacts to the attempt too, not to the wording', () => {
  /*
   * The same trap one level down, and the more dangerous version of it: the shake is shared by every
   * PIN prompt in the app, so keying it on the message would have broken the feedback everywhere at
   * once. `WRONG_PIN` resolves to one constant sentence, so `[error]` alone fires once per session.
   */
  it('does not shake from an effect that watches only the message', () => {
    expect(KEYPAD).not.toMatch(/\}, \[error, shake\]\)/);
  });

  it('watches the digits, so every rejected attempt shakes', () => {
    expect(KEYPAD).toMatch(/\}, \[value, error, shake\]\)/);
  });

  it('treats a full PIN going empty while an error shows as the rejection', () => {
    /*
     * The signal has to be per-attempt without asking the callers for a counter. The caller already
     * clears the digits on a rejection, so the collapse from PIN_LENGTH to zero IS the attempt
     * failing — derived from state that already exists rather than from a new convention.
     */
    expect(KEYPAD).toMatch(/previousLength/);
    expect(KEYPAD).toMatch(/const wasFull = previousLength\.current >= PIN_LENGTH;/);
    expect(KEYPAD).toMatch(/if \(!error \|\| !wasFull \|\| value\.length !== 0\) return;/);
  });

  it('and every prompt gets the per-attempt clear, so a second wrong PIN is never a lockout', () => {
    /*
     * `PinStepUp` kept the exact bug `CheckoutSheet` had already been fixed for — `if (error)
     * setPin('')` on `[error]` — because they were separate implementations. A second consecutive
     * wrong PIN left four filled boxes and a keypad that refuses input at PIN_LENGTH: every press did
     * nothing, which reads as the app hanging.
     *
     * `PinSheet` then turned out to still have it, unnoticed, because the assertions here named the
     * two files that had been reported rather than the rule itself. Enumerating the callers is the
     * fix: a prompt cannot be forgotten if the list is what is checked.
     */
    for (const rel of [
      'components/PinStepUp.tsx',
      'components/CheckoutSheet.tsx',
      'components/PinSheet.tsx',
      'components/PinPad.tsx',
    ] as const) {
      const src = code(rel);
      expect(src, `${rel} clears on the message`).not.toMatch(
        /if \(error\) setPin\(''\);\s*\}, \[error\]\)/,
      );
      /* The busy flag is passed in, which is what makes the clear per-attempt. */
      expect(src, `${rel} does not hand the hook an in-flight flag`).toMatch(
        /usePinDigits\(\{ busy: \w+, error \}\)/,
      );
    }
  });
});

describe('no haptic claims an outcome before there is one', () => {
  it('fires no Success notification on the fourth digit', () => {
    /*
     * Scoped to the key handler rather than the file, because a Success buzz elsewhere — driven by
     * a provider verdict — is correct and is what the screens do.
     *
     * The handler is `PinKeypad`'s `press` now; `CheckoutSheet`'s `handleKey` was deleted with its
     * private keypad. Worth noting that the previous version of this test sliced from
     * `indexOf('const handleKey')`, which returns -1 once that function is gone — `slice(-1, n)` then
     * searches one trailing character and passes no matter what the code does. An assertion anchored
     * to a name that can disappear is an assertion that silently stops looking.
     */
    const press = KEYPAD.slice(KEYPAD.indexOf('const press = (key: string)'));
    expect(press).not.toBe('');
    const handler = press.slice(0, press.indexOf('return ('));
    expect(handler).not.toBe('');
    expect(handler).not.toMatch(/NotificationFeedbackType\.Success/);
  });

  it('still gives per-key feedback, so the keypad does not go silent', () => {
    /*
     * Asserted in `PinKeypad` now. `CheckoutSheet`'s `handleKey` was deleted when it stopped owning a
     * keypad — the weighting it carried (Medium for a digit, Light for delete) moved with the keys, so
     * every prompt gets it rather than only this one.
     */
    expect(KEYPAD).toMatch(/ImpactFeedbackStyle\.Medium/);
    expect(KEYPAD).toMatch(/ImpactFeedbackStyle\.Light/);
  });

  it('still submits on the fourth digit, after the last box paints', () => {
    /*
     * The delay exists so the fourth box is visibly filled before the sheet switches to processing —
     * without it the PIN appears to have been submitted on three digits. It moved into `PinKeypad`
     * with the key handling; the sheet now supplies `onComplete` and the keypad chooses the moment.
     */
    expect(KEYPAD).toMatch(/next\.length === PIN_LENGTH/);
    expect(KEYPAD).toMatch(/setTimeout\(\(\) => onComplete\(next\), \d+\)/);
  });
});

describe('pinErrorText', () => {
  const outcome = (over: { attemptsLeft?: number | null } = {}) => ({
    message: 'That Payment PIN is incorrect.',
    attemptsLeft: null as number | null,
    ...over,
  });

  it('appends the count, because the account locks after four misses', () => {
    expect(pinErrorText(outcome({ attemptsLeft: 3 }))).toBe(
      'That Payment PIN is incorrect. 3 tries left.',
    );
  });

  it('says "try" in the singular, which is the attempt that matters most', () => {
    expect(pinErrorText(outcome({ attemptsLeft: 1 }))).toBe(
      'That Payment PIN is incorrect. 1 try left.',
    );
  });

  it('adds nothing when the server did not say', () => {
    expect(pinErrorText(outcome())).toBe('That Payment PIN is incorrect.');
  });

  it('adds nothing at zero rather than counting down to a lock already applied', () => {
    /*
     * The server returns ACCOUNT_LOCKED once there are none left, with its own copy and with the
     * keypad closed. Rendering "0 tries left" would mean the two disagreed about the state.
     */
    expect(pinErrorText(outcome({ attemptsLeft: 0 }))).toBe('That Payment PIN is incorrect.');
    expect(pinErrorText(outcome({ attemptsLeft: -1 }))).toBe('That Payment PIN is incorrect.');
  });
});

describe('every in-sheet bill screen shows the attempt count', () => {
  const SCREENS = [
    'app/airtime.tsx',
    'app/data-plans.tsx',
    'app/electricity.tsx',
    'app/cable.tsx',
    'app/broadband.tsx',
  ];

  it('uses the shared helper rather than a local variant', () => {
    /*
     * Four of these five stored `attemptsLeft` in their own `useState` and never rendered it — the
     * single most consequential number on the screen, captured and dropped. The fifth wrote the
     * formatting out longhand. One helper, five call sites.
     */
    for (const rel of SCREENS) {
      expect(code(rel), rel).toMatch(/setPinError\(pinErrorText\(/);
    }
  });

  it('keeps no write-only attempt state behind', () => {
    for (const rel of SCREENS) {
      expect(code(rel), rel).not.toMatch(/setAttemptsLeft/);
    }
  });
});
