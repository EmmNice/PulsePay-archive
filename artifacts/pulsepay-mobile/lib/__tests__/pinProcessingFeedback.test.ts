import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const MOBILE = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), 'utf8');
const code = (rel: string) =>
  read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

describe('the PIN boxes survive submission', () => {
  const keypad = code('components/PinKeypad.tsx');
  const hook = code('hooks/usePinDigits.ts');

  it('does not clear the pin at the moment it is handed over', () => {
    expect(keypad).not.toMatch(/onComplete\(next\);\s*onChange\(''\)/);
    expect(keypad).toMatch(/setTimeout\(\(\) => onComplete\(next\), \d+\)/);
  });

  it('clears only when the PIN was rejected, which is the one time retyping is right', () => {
    expect(hook).toMatch(/if \(busy \|\| !error \|\| handledFailure\.current\) return;/);
    expect(hook).toMatch(/setPin\(''\)/);
  });

  it('imports useEffect where the clear-on-rejection actually runs', () => {
    expect(read('hooks/usePinDigits.ts')).toMatch(/import \{[^}]*useEffect/);
  });
});

describe('the keypad is inert while a request is in flight', () => {
  const keypad = code('components/PinKeypad.tsx');
  const pad = code('components/PinPad.tsx');

  it('passes the in-flight flag down, so the keys actually go dead', () => {
    expect(pad).toMatch(/disabled=\{loading\}/);
  });

  it('swallows input in the handler, as defence in depth', () => {
    const press = keypad.slice(keypad.indexOf('const press = (key: string)'));
    expect(press).not.toBe('');
    expect(press.slice(0, 120)).toMatch(/if \(disabled\) return;/);
  });

  it('and dims the grid, so it looks as dead as it behaves', () => {
    expect(keypad).toMatch(/disabled && styles\.keypadDisabled/);
  });

  it('draws the shared keypad rather than raising the OS keyboard', () => {
    expect(pad).not.toMatch(/keyboardType/);
    expect(pad).toMatch(/<PinKeypad[\s/>]/);
  });
});

describe('a processing screen is shown, for every PIN flow', () => {
  const stepUp = code('components/PinStepUp.tsx');

  it('PinStepUp renders the overlay when loading', () => {
    expect(stepUp).toMatch(/<ProcessingOverlay visible=\{!!loading\}/);
  });

  it('tells the customer what is being authorised, not just that something is happening', () => {
    expect(stepUp).toMatch(/<ProcessingOverlay[^>]*summary=\{summary\}/);
  });

  it('every PIN-authorised flow passes loading, so every one gets the overlay', () => {
    const flows = ['app/card-detail.tsx'];
    for (const flow of flows) {
      const src = read(flow);
      const at = src.indexOf('<PinStepUp');
      expect(at, `${flow} does not render PinStepUp`).toBeGreaterThan(-1);
      const element = src.slice(at, src.indexOf('/>', at) + 2);
      expect(element, `${flow} does not pass loading to PinStepUp`).toMatch(/loading=/);
    }
  });

  it('every in-sheet bill flow reports its own in-flight state', () => {
    for (const flow of [
      'app/airtime.tsx',
      'app/data-plans.tsx',
      'app/cable.tsx',
      'app/electricity.tsx',
      'app/send-external.tsx',
    ]) {
      const src = code(flow);
      const at = src.indexOf('<CheckoutSheet');
      expect(at, `${flow} does not render CheckoutSheet`).toBeGreaterThan(-1);
      const element = src.slice(at, src.indexOf('/>', at) + 2);
      expect(element, `${flow} does not pass processing`).toMatch(/processing=\{loading\}/);
    }

    const sheet = code('components/CheckoutSheet.tsx');
    expect(sheet).toMatch(/processing \?/);
    expect(sheet).toContain('const dismissable = !processing');
  });

  it('every in-sheet bill flow offers biometrics as well as the PIN', () => {
    for (const flow of [
      'app/airtime.tsx',
      'app/data-plans.tsx',
      'app/cable.tsx',
      'app/electricity.tsx',
      'app/send-external.tsx',
    ]) {
      const src = code(flow);
      const element = src.slice(src.indexOf('<CheckoutSheet'), src.indexOf('/>', src.indexOf('<CheckoutSheet')) + 2);
      expect(element, `${flow} has no biometricScope`).toMatch(/biometricScope=/);
      expect(element, `${flow} never consumes the grant`).toMatch(/onBiometricAuthorized=/);
    }
  });
});

describe('the overlay does not lie about what can be undone', () => {
  const overlay = code('components/ProcessingOverlay.tsx');

  it('offers no cancel button', () => {
    expect(overlay).not.toMatch(/Cancel|cancel/);
  });

  it('tells the customer what happens if they leave, without asking them to stay', () => {
    expect(overlay).toMatch(/continues even if you leave/i);
    expect(overlay).not.toMatch(/keep this screen open/i);
  });

  it('swallows the Android back button rather than dismissing', () => {
    expect(overlay).toMatch(/onRequestClose=\{\(\) => \{\}\}/);
  });

  it('announces itself to a screen reader', () => {
    expect(overlay).toMatch(/accessibilityLiveRegion="assertive"/);
  });
});

describe('the transaction PIN is confirmed in a sheet, not inline', () => {
  const security = code('app/security.tsx');
  const sheet = code('components/PinSheet.tsx');

  it('the security screen no longer renders a bare PinPad in its scroll content', () => {
    expect(security).not.toMatch(/<PinPad\b/);
    expect(security).toMatch(/<PinSheet\b/);
  });

  it('the sheet is a real overlay over the current screen', () => {
    expect(sheet).toMatch(/<Modal\b/);
    expect(sheet).toContain('transparent');
    expect(sheet).toMatch(/justifyContent:\s*'flex-end'/);
    expect(sheet).toMatch(/rgba\(0,0,0,/);
    expect(sheet).toContain('accessibilityViewIsModal');
  });

  it('reuses the shared DRAWN keypad rather than reimplementing one', () => {
    expect(sheet).toMatch(/import \{ PinKeypad \}/);
    expect(sheet, 'PinPad raises the OS keyboard over the sheet').not.toMatch(/<PinPad\b/);

    const keypad = code('components/PinKeypad.tsx');
    expect(keypad).toMatch(/export function PinKeypad/);
    expect(keypad).not.toMatch(/TextInput/);
  });

  it('the full-screen PIN step uses the drawn keypad too', () => {
    const stepUp = code('components/PinStepUp.tsx');
    expect(stepUp).toMatch(/<PinKeypad/);
    expect(stepUp, 'the OS keyboard does not belong beside a transaction PIN').not.toMatch(/<PinPad\b/);
  });

  it('PinPad is still used where a PIN is SET, not spent', () => {
    for (const screen of ['app/(auth)/pin-setup.tsx', 'app/security.tsx']) {
      expect(code(screen), `${screen} should still use PinPad`).toMatch(/PinPad/);
    }
  });

  it('can be dismissed the two ways people try', () => {
    expect(sheet).toMatch(/onPress=\{onDismiss\}/);
    expect(sheet).toMatch(/onRequestClose=\{onDismiss\}/);
  });

  it('cannot be cancelled out from under an in-flight request', () => {
    expect(sheet).toMatch(/disabled=\{loading\}/);
  });

  it('keeps the never-ask-for-your-PIN warning where the PIN is typed', () => {
    expect(sheet).toMatch(/never ask for your PIN/i);
  });
});
