/**
 * Biometric first, PIN always reachable. One rule, asserted across every surface that uses it —
 * with ONE documented exception: the card privacy gate is PIN-FIRST (biometric optional, never
 * auto-fired), because its auto-prompt raised the OS "Powered by Knox" sheet unbidden on a read-only
 * screen. The invariant this file actually guards — the credential is never gated behind biometric
 * success — holds there too, and its own describe block below spells the exception out.
 *
 * ## The instruction
 *
 * *"Biometric available → prompt Face ID/fingerprint first → if it succeeds, continue. If it fails,
 * is cancelled, or is unavailable, automatically offer the normal transaction PIN as the fallback. Do
 * not lock the user out simply because biometric authentication failed. The user should always be
 * able to choose the PIN fallback, subject to the existing PIN security and lockout rules. Apply this
 * consistently wherever this authentication step is required across the app."*
 *
 * ## Why a file, and why it reads source rather than rendering
 *
 * The rule is cross-cutting: fourteen files touch biometric authentication, and the property is not
 * about any one of them. It is that **no surface anywhere gates the PIN behind biometric success** —
 * a negative, universal claim, which is exactly what a per-screen behavioural test cannot make.
 *
 * The money flows already satisfied it — `useTxnBiometricStepUp` was written for this and its
 * docblock says so. `SectionPinGate` did not: it had no biometric at all, so a customer who mistyped
 * four times lost read-only access to their own cards for 24 hours. These assertions exist so the
 * next surface added gets the same behaviour without the reasoning being rediscovered.
 *
 * The final clause of the instruction is honoured literally: *subject to the existing PIN security
 * and lockout rules*. Nothing here weakens the PIN. A wrong PIN still costs an attempt and four still
 * lock money-out for 24 hours. What changed is that a customer is no longer forced to risk those
 * attempts in order to LOOK at something, and a failed face scan costs nothing at all.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const codeOnly = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ')
    .replace(/^\s*\*.*$/gm, ' ');

const HOOK = codeOnly(read('hooks/useTxnBiometricStepUp.ts'));
const STEP_UP = codeOnly(read('components/PinStepUp.tsx'));
const GATE = codeOnly(read('components/SectionPinGate.tsx'));
const APP_LOCK = codeOnly(read('lib/appLock.ts'));

describe('the money step-up prompts biometrics first, then falls back', () => {
  it('attempts automatically rather than waiting for a tap', () => {
    /*
     * "Prompt the user with biometrics first", not "show a button that then prompts". A check that
     * needs an extra tap before it even tries is slower than typing four digits, which defeats it.
     */
    expect(HOOK).toContain('void attempt();');
    expect(HOOK).toContain('attempted.current = true;');
  });

  it('distinguishes "nothing to try" from "tried and failed"', () => {
    /*
     * Both must leave the PIN reachable, but they are different screens: `unavailable` shows the pad
     * with no biometric chrome at all, `failed` shows it WITH an offer to try again, because there is
     * a credential worth retrying.
     */
    expect(HOOK).toContain("setState('unavailable')");
    expect(HOOK).toContain("setState('failed')");
  });

  it('resolves a thrown plumbing error to failed, not to a dead end', () => {
    /*
     * THE assertion. If a biometric library error could leave the hook stuck in `prompting`, the PIN
     * pad would never appear and the customer would be locked out by a bug in a convenience feature.
     */
    const attemptFn = HOOK.slice(HOOK.indexOf('const attempt = useCallback'));
    const catchBlock = attemptFn.slice(attemptFn.indexOf('} catch'), attemptFn.indexOf('}, ['));
    expect(catchBlock).toContain("setState('failed')");
    // And never a state that means "no PIN for you".
    expect(HOOK).not.toMatch(/setState\('locked'\)|setState\('blocked'\)/);
  });

  it('lets the customer ask for another attempt', () => {
    expect(HOOK).toMatch(/const retry = useCallback/);
    expect(HOOK).toContain('return { state, label, retry };');
  });

  it('renders the keypad whatever the biometric did', () => {
    /*
     * The fallback is only real if the pad is unconditional. This asserts there is no biometric state
     * that returns early before `PinKeypad` — the biometric chrome above it varies, the keypad does
     * not.
     */
    const keypadAt = STEP_UP.indexOf('<PinKeypad');
    expect(keypadAt).toBeGreaterThan(-1);
    const beforeKeypad = STEP_UP.slice(0, keypadAt);
    /*
     * No `return` guarded on a biometric state between the component opening and the keypad. A
     * `biometric.state === 'failed'` early return is precisely the regression this forbids.
     */
    expect(beforeKeypad).not.toMatch(/if \(biometric\.state[^)]*\)\s*return/);
    expect(beforeKeypad).not.toMatch(/if \(!biometric[^)]*\)\s*return null/);
  });

  it('offers "try again" only when there is a credential to retry', () => {
    // Gated on `biometricEnabled` (scope AND handler both supplied) — the same condition that
    // decides whether the step-up biometric runs at all, so a bare PIN pad shows no retry either.
    expect(STEP_UP).toContain("const showRetry = biometricEnabled && biometric.state === 'failed';");
  });

  it('only auto-fires the step-up biometric when the prompt supplied a scope AND a handler', () => {
    /*
     * The reported "fingerprint keeps appearing on Home" bug. PinStepUp is a reusable PIN pad;
     * the card gate renders it as a plain keypad with neither prop. useTxnBiometricStepUp defaults
     * enabled:true, so without this guard the bare gate auto-fired the OS sheet on mount — and the
     * remount-on-departure of the Cards subtree re-fired it behind the Home screen. Gating the
     * hook on both props makes a keypad-only prompt exactly that: keypad only.
     */
    expect(STEP_UP).toContain("const biometricEnabled = !!biometricScope && !!onBiometricAuthorized;");
    const call = STEP_UP.slice(STEP_UP.indexOf("useTxnBiometricStepUp("));
    expect(call.slice(0, call.indexOf(");") + 1)).toContain("enabled: biometricEnabled");
  });
});

describe('the card privacy gate keeps the PIN reachable — PIN-first, biometric optional', () => {
  /*
   * The one deliberate DEPARTURE from "biometric first". Everywhere else prompts the sheet
   * automatically; the card gate does not, and must not. Reported twice: the auto-prompt raised the
   * OS "Powered by Knox" sheet unbidden every time the read-only section opened. The instruction was
   * to ask for the transaction PIN on entry, so entry now shows the PIN pad and the biometric is a
   * button the customer taps. The rule the FILE enforces — the credential is always reachable — is
   * unchanged and is what makes this safe: PIN by default, biometric on demand.
   */
  it('does not auto-fire the biometric on entry', () => {
    // The old auto-prompt is gone: no `autoPrompted` latch, and the mount effect only DETECTS the
    // biometric — nothing in it calls `runBiometric`, so no sheet can appear unbidden.
    expect(GATE).not.toContain('autoPrompted');
    const effect = GATE.slice(GATE.indexOf('let cancelled = false'), GATE.indexOf('}, [gated]'));
    expect(effect).toContain('checkBiometricAvailability');
    expect(effect).not.toContain('runBiometric');
  });

  it('still offers the biometric as an optional escape hatch, fired only by a tap', () => {
    /*
     * Not removed outright: a customer whose transaction PIN is locked for 24h needs a way to VIEW
     * their read-only cards, and this button is it — being locked out of MOVING money must not mean
     * being locked out of SEEING it. It runs only from an explicit press.
     */
    expect(GATE).toContain('attemptBiometricUnlock');
    expect(GATE).toContain('onPress={() => void runBiometric()}');
  });

  it('always renders the PIN pad, with the biometric button after it and never gating it', () => {
    /*
     * Unconditional: `<PinStepUp` is not inside a `biometric.available` branch. The biometric LINK is
     * conditional — an unlock button that cannot work is worse than none — but the pad never is.
     */
    const padAt = GATE.indexOf('<PinStepUp');
    expect(padAt).toBeGreaterThan(-1);
    /*
     * The affordance now travels INSIDE the pad, via `belowKeypad`, because as a sibling it was laid
     * out under the floating tab bar and could not be seen or pressed. So "after the pad" is no
     * longer the right shape to assert — what matters is unchanged and is asserted directly: the pad
     * is UNCONDITIONAL, and only the biometric link is conditional on the device having one.
     */
    const retryAt = GATE.indexOf('biometric?.available ? (');
    expect(retryAt, 'the biometric affordance must be conditional on availability').toBeGreaterThan(padAt);
    // The pad is not nested inside any biometric-availability branch.
    const beforePad = GATE.slice(0, padAt);
    const opensBiometricBranch = /biometric\?\.available \? \([^)]*$/.test(beforePad);
    expect(opensBiometricBranch, 'the PIN pad must never be gated on the biometric').toBe(false);
  });

  it('cannot strand the customer if the OS sheet never answers', () => {
    /*
     * The holding state that hides the keypad while the sheet is up is a nicety. Being unable to
     * REACH the keypad is not, and it is what a hung OS prompt would cause. After the timeout the pad
     * appears whatever the biometric is doing, and a late success still unlocks.
     */
    expect(GATE).toContain('setBiometricRunning(false)');
    expect(GATE).toMatch(/setTimeout\(\(\) => setBiometricRunning\(false\), \d+/);
    expect(GATE, 'the timer must be cleared on the normal path').toContain('clearTimeout(');
  });

  it('keeps a locked-out customer a way in, and says so', () => {
    // "card details stay hidden until then" was a dead end presented as a fact.
    const locked = GATE.slice(GATE.indexOf('res?.locked'));
    expect(locked.slice(0, 700)).toContain('biometric?.available');
  });
});

describe('the app lock follows it too', () => {
  it('returns locked for every non-affirmative biometric outcome', () => {
    /*
     * The important direction. A biometric helper that returned true on an error would be an unlock
     * bypass — `lib/appLock.ts` records that a previous version did exactly that.
     */
    expect(APP_LOCK).toContain('reason: "error", fallbackToPassword: true');
    expect(APP_LOCK).toContain('reason: "cancelled", fallbackToPassword: true');
    expect(APP_LOCK).toContain('reason: "unavailable", fallbackToPassword: true');
  });

  it('names the fallback on every locked outcome', () => {
    /*
     * `fallbackToPassword: true` on all of them is what tells the caller to route to the credential
     * path rather than leaving the customer looking at a dead screen.
     */
    const outcomes = APP_LOCK.match(/unlocked: false/g) ?? [];
    const fallbacks = APP_LOCK.match(/fallbackToPassword: true/g) ?? [];
    expect(outcomes.length).toBeGreaterThan(0);
    expect(fallbacks.length).toBe(outcomes.length);
  });
});

describe('no surface anywhere gates its credential behind biometric success', () => {
  /**
   * Every file that authenticates with a biometric. Enumerated rather than globbed, so adding a new
   * one is a deliberate act that puts it under this rule.
   */
  const SURFACES = [
    'components/PinStepUp.tsx',
    'components/SectionPinGate.tsx',
    'components/CheckoutSheet.tsx',
    'components/AppLockGate.tsx',
    'app/send-internal.tsx',
    'app/send-external.tsx',
    'app/airtime.tsx',
    'app/data-plans.tsx',
    'app/cable.tsx',
    'app/electricity.tsx',
    'app/broadband.tsx',
    'app/create-card.tsx',
    'app/card-detail.tsx',
  ] as const;

  it('every enumerated surface actually exists', () => {
    // An enumeration that has drifted from the tree silently stops enforcing anything.
    for (const rel of SURFACES) {
      expect(fs.existsSync(path.join(ROOT, rel)), `${rel} is missing`).toBe(true);
    }
  });

  it.each(SURFACES)('%s keeps the credential reachable', (rel) => {
    const src = codeOnly(read(rel));
    /*
     * The forbidden shapes: refusing to render, or disabling, the credential entry because a
     * biometric did not succeed. Written as patterns rather than a review note because this is the
     * one mistake that turns a convenience into a lockout, and it would look reasonable in a diff.
     */
    expect(src, `${rel} hides its credential entry unless a biometric succeeded`).not.toMatch(
      /biometric\.state !== 'succeeded'[^)]*\)\s*return null/,
    );
    expect(src, `${rel} disables the keypad on a biometric failure`).not.toMatch(
      /disabled=\{[^}]*biometric\.state === 'failed'/,
    );
    expect(src, `${rel} requires a biometric nonce before the PIN may be used`).not.toMatch(
      /if \(!(biometricNonce|nonce|grant)\)\s*return(?!\s+\w+\()/,
    );
  });

  it('and none of them treats an unavailable biometric as a blocker', () => {
    for (const rel of SURFACES) {
      const src = codeOnly(read(rel));
      expect(src, `${rel} blocks on unavailable`).not.toMatch(
        /state === 'unavailable'[\s\S]{0,80}return null/,
      );
    }
  });
});
