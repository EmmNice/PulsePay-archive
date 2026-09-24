import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { pinErrorText } from '../errors';

const MOBILE = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), 'utf8');
const code = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');

const SHEET = code('components/CheckoutSheet.tsx');
const KEYPAD = code('components/PinKeypad.tsx');

const HOOK = code('hooks/usePinDigits.ts');

describe('the rule reacts to the attempt, not to the wording', () => {
  it('does not clear the PIN from an effect that watches only the message', () => {
    expect(HOOK).not.toMatch(/if \(error\) setPin\(''\);\s*\}, \[error\]\)/);
  });

  it('watches the in-flight flag alongside the message', () => {
    expect(HOOK).toMatch(/\}, \[busy, error\]\)/);
  });

  it('guards on a ref so one attempt produces exactly one reaction', () => {
    expect(HOOK).toMatch(/handledFailure/);
    expect(HOOK).toMatch(/handledFailure\.current = true;/);
    expect(HOOK).toMatch(/if \(busy\) handledFailure\.current = false;/);
  });

  it('empties the boxes on failure, which is what the keypad reacts to', () => {
    const effect = HOOK.slice(
      HOOK.indexOf('if (busy || !error || handledFailure.current) return;'),
    ).slice(0, 400);
    expect(effect).toMatch(/setPin\(''\)/);
  });

  it('re-arms on an explicit reset, so a reopened prompt still reacts', () => {
    const reset = HOOK.slice(HOOK.indexOf('const reset = useCallback('));
    expect(reset).not.toBe('');
    expect(reset.slice(0, 200)).toMatch(/setPin\(''\)/);
    expect(reset.slice(0, 200)).toMatch(/handledFailure\.current = false;/);
    expect(code('components/CheckoutSheet.tsx')).toMatch(/if \(!visible\)/);
  });

  it('is the only implementation, so no prompt can carry a stale variant', () => {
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
    expect(SHEET).not.toMatch(/NotificationFeedbackType\.Error/);
    expect(KEYPAD).toMatch(/NotificationFeedbackType\.Error/);
  });
});

describe('the keypad reacts to the attempt too, not to the wording', () => {
  it('does not shake from an effect that watches only the message', () => {
    expect(KEYPAD).not.toMatch(/\}, \[error, shake\]\)/);
  });

  it('watches the digits, so every rejected attempt shakes', () => {
    expect(KEYPAD).toMatch(/\}, \[value, error, shake\]\)/);
  });

  it('treats a full PIN going empty while an error shows as the rejection', () => {
    expect(KEYPAD).toMatch(/previousLength/);
    expect(KEYPAD).toMatch(/const wasFull = previousLength\.current >= PIN_LENGTH;/);
    expect(KEYPAD).toMatch(/if \(!error \|\| !wasFull \|\| value\.length !== 0\) return;/);
  });

  it('and every prompt gets the per-attempt clear, so a second wrong PIN is never a lockout', () => {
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
      expect(src, `${rel} does not hand the hook an in-flight flag`).toMatch(
        /usePinDigits\(\{ busy: \w+, error \}\)/,
      );
    }
  });
});

describe('no haptic claims an outcome before there is one', () => {
  it('fires no Success notification on the fourth digit', () => {
    const press = KEYPAD.slice(KEYPAD.indexOf('const press = (key: string)'));
    expect(press).not.toBe('');
    const handler = press.slice(0, press.indexOf('return ('));
    expect(handler).not.toBe('');
    expect(handler).not.toMatch(/NotificationFeedbackType\.Success/);
  });

  it('still gives per-key feedback, so the keypad does not go silent', () => {
    expect(KEYPAD).toMatch(/ImpactFeedbackStyle\.Medium/);
    expect(KEYPAD).toMatch(/ImpactFeedbackStyle\.Light/);
  });

  it('still submits on the fourth digit, after the last box paints', () => {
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
