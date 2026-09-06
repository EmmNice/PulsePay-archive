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
 *   - `PinPad` has the same `if (error) setPin('')` shape and does NOT have the bug, because its
 *     dependency array also carries `loading`, which changes on every attempt.
 *   - `broadband.tsx` was the only bill screen that appended "2 tries left" to the sentence, so
 *     its message differed each time — and broadband was the only one that never locked up.
 *
 * Both worked by accident. The fix keys on the attempt itself so neither accident is load-bearing.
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

describe('the sheet reacts to the attempt, not to the wording', () => {
  it('no longer clears the PIN from an effect that watches only the message', () => {
    /*
     * The precise shape of the bug. A dependency array of `[error]` alone cannot distinguish
     * "same failure again" from "no new failure", and for a wrong PIN those are the same string.
     */
    expect(SHEET).not.toMatch(/if \(error\) setPin\(''\);\s*\}, \[error\]\)/);
  });

  it('watches the in-flight flag alongside the message', () => {
    // `processing` rising is what marks a new attempt; its fall with an error present is a failure.
    expect(SHEET).toMatch(/\}, \[processing, error\]\)/);
  });

  it('guards on a ref so one attempt produces exactly one reaction', () => {
    expect(SHEET).toMatch(/handledFailure/);
    expect(SHEET).toMatch(/handledFailure\.current = true;/);
    // Rearmed when a new attempt starts, otherwise only the first failure per sheet would react.
    expect(SHEET).toMatch(/if \(processing\) handledFailure\.current = false;/);
  });

  it('empties the boxes and buzzes on failure', () => {
    const effect = SHEET.slice(
      SHEET.indexOf('if (processing || !error || handledFailure.current) return;'),
    ).slice(0, 400);
    expect(effect).toMatch(/setPin\(''\)/);
    expect(effect).toMatch(/NotificationFeedbackType\.Error/);
  });
});

describe('no haptic claims an outcome before there is one', () => {
  it('fires no Success notification on the fourth digit', () => {
    /*
     * Scoped to the key handler rather than the file, because a Success buzz elsewhere — driven by
     * a provider verdict — is correct and is what the screens do.
     */
    const handler = SHEET.slice(SHEET.indexOf('const handleKey'), SHEET.indexOf('const translateY'));
    expect(handler).not.toMatch(/NotificationFeedbackType\.Success/);
  });

  it('still gives per-key feedback, so the keypad does not go silent', () => {
    const handler = SHEET.slice(SHEET.indexOf('const handleKey'), SHEET.indexOf('const translateY'));
    expect(handler).toMatch(/ImpactFeedbackStyle\.Medium/);
    expect(handler).toMatch(/ImpactFeedbackStyle\.Light/);
  });

  it('still submits on the fourth digit', () => {
    // The delay exists so the fourth box paints before the sheet switches to processing.
    expect(SHEET).toMatch(/setTimeout\(\(\) => onAuthorize\(next\), 140\)/);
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
