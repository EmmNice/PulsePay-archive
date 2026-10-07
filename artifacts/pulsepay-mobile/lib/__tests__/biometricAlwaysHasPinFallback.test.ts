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
    expect(HOOK).toContain('void attempt();');
    expect(HOOK).toContain('attempted.current = true;');
  });

  it('distinguishes "nothing to try" from "tried and failed"', () => {
    expect(HOOK).toContain("setState('unavailable')");
    expect(HOOK).toContain("setState('failed')");
  });

  it('resolves a thrown plumbing error to failed, not to a dead end', () => {
    const attemptFn = HOOK.slice(HOOK.indexOf('const attempt = useCallback'));
    const catchBlock = attemptFn.slice(attemptFn.indexOf('} catch'), attemptFn.indexOf('}, ['));
    expect(catchBlock).toContain("setState('failed')");
    expect(HOOK).not.toMatch(/setState\('locked'\)|setState\('blocked'\)/);
  });

  it('lets the customer ask for another attempt', () => {
    expect(HOOK).toMatch(/const retry = useCallback/);
    expect(HOOK).toContain('return { state, label, retry };');
  });

  it('renders the keypad whatever the biometric did', () => {
    const keypadAt = STEP_UP.indexOf('<PinKeypad');
    expect(keypadAt).toBeGreaterThan(-1);
    const beforeKeypad = STEP_UP.slice(0, keypadAt);
    expect(beforeKeypad).not.toMatch(/if \(biometric\.state[^)]*\)\s*return/);
    expect(beforeKeypad).not.toMatch(/if \(!biometric[^)]*\)\s*return null/);
  });

  it('offers "try again" only when there is a credential to retry', () => {
    expect(STEP_UP).toContain("const showRetry = biometricEnabled && biometric.state === 'failed';");
  });

  it('only auto-fires the step-up biometric when the prompt supplied a scope AND a handler', () => {
    expect(STEP_UP).toContain("const biometricEnabled = !!biometricScope && !!onBiometricAuthorized;");
    const call = STEP_UP.slice(STEP_UP.indexOf("useTxnBiometricStepUp("));
    expect(call.slice(0, call.indexOf(");") + 1)).toContain("enabled: biometricEnabled");
  });
});

describe('the card privacy gate keeps the PIN reachable — PIN-first, biometric optional', () => {
  it('does not auto-fire the biometric on entry', () => {
    expect(GATE).not.toContain('autoPrompted');
    const effect = GATE.slice(
      GATE.indexOf('let cancelled = false'),
      GATE.indexOf('}, [canUnlockWithExistingPin, gated]'),
    );
    expect(effect).toContain('checkBiometricAvailability');
    expect(effect).not.toContain('runBiometric');
  });

  it('still offers the biometric as an optional escape hatch, fired only by a tap', () => {
    expect(GATE).toContain('attemptBiometricUnlock');
    expect(GATE).toContain('onPress={() => void runBiometric()}');
  });

  it('always renders the PIN pad, with the biometric button after it and never gating it', () => {
    const padAt = GATE.indexOf('<PinStepUp');
    expect(padAt).toBeGreaterThan(-1);
    const retryAt = GATE.indexOf('biometric?.available ? (');
    expect(retryAt, 'the biometric affordance must be conditional on availability').toBeGreaterThan(padAt);
    const beforePad = GATE.slice(0, padAt);
    const opensBiometricBranch = /biometric\?\.available \? \([^)]*$/.test(beforePad);
    expect(opensBiometricBranch, 'the PIN pad must never be gated on the biometric').toBe(false);
  });

  it('cannot strand the customer if the OS sheet never answers', () => {
    expect(GATE).toContain('setBiometricRunning(false)');
    expect(GATE).toMatch(/setTimeout\(\(\) => setBiometricRunning\(false\), \d+/);
    expect(GATE, 'the timer must be cleared on the normal path').toContain('clearTimeout(');
  });

  it('keeps a locked-out customer a way in, and says so', () => {
    const locked = GATE.slice(GATE.indexOf('res?.locked'));
    expect(locked.slice(0, 700)).toContain('biometric?.available');
  });
});

describe('the app lock follows it too', () => {
  it('returns locked for every non-affirmative biometric outcome', () => {
    expect(APP_LOCK).toContain('reason: "error", fallbackToPassword: true');
    expect(APP_LOCK).toContain('reason: "cancelled", fallbackToPassword: true');
    expect(APP_LOCK).toContain('reason: "unavailable", fallbackToPassword: true');
  });

  it('names the fallback on every locked outcome', () => {
    const outcomes = APP_LOCK.match(/unlocked: false/g) ?? [];
    const fallbacks = APP_LOCK.match(/fallbackToPassword: true/g) ?? [];
    expect(outcomes.length).toBeGreaterThan(0);
    expect(fallbacks.length).toBe(outcomes.length);
  });
});

describe('no surface anywhere gates its credential behind biometric success', () => {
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
    for (const rel of SURFACES) {
      expect(fs.existsSync(path.join(ROOT, rel)), `${rel} is missing`).toBe(true);
    }
  });

  it.each(SURFACES)('%s keeps the credential reachable', (rel) => {
    const src = codeOnly(read(rel));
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
