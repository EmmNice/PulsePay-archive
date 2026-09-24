import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SCREEN = readFileSync(join(__dirname, '..', '..', 'app', 'card-detail.tsx'), 'utf8');
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
const CODE = codeOnly(SCREEN);

const handler = (name: string): string => {
  const at = CODE.indexOf(`const ${name} = async (`);
  expect(at, `${name} not found — it was renamed`).toBeGreaterThan(-1);
  const end = CODE.indexOf('\n  };', at);
  expect(end, `could not find the end of ${name}`).toBeGreaterThan(at);
  return CODE.slice(at, end);
};

const PIN_AUTHORISED_ACTIONS = [
  'submitWithdraw',
  'submitFund',
  'submitTerminate',
] as const;

describe('every PIN-authorised card action classifies PIN failures', () => {
  for (const name of PIN_AUTHORISED_ACTIONS) {
    it(`${name} calls handlePinFailure in its catch`, () => {
      const body = handler(name);
      expect(body, `${name} must classify PIN failures`).toContain('handlePinFailure(err)');
      const classifyAt = body.indexOf('handlePinFailure(err)');
      const genericAt = body.indexOf('toUserMessage(err');
      if (genericAt > -1) {
        expect(classifyAt, `${name} classifies too late`).toBeLessThan(genericAt);
      }
    });
  }

  it('handlePinFailure covers the lockout, and says money-out is what is paused', () => {
    const at = CODE.indexOf('const handlePinFailure');
    const body = CODE.slice(at, CODE.indexOf('\n  };', at));
    expect(body).toContain("code === 'ACCOUNT_LOCKED'");
    expect(body).toContain('setDialog(');
    const locked = body.slice(body.indexOf("code === 'ACCOUNT_LOCKED'"));
    expect(locked).toContain('resetPinState()');
    expect(locked).toContain('setDialog(');
  });
});

describe('an error reaches the step the customer is actually on', () => {
  it('withdrawal surfaces the failure on the PIN step, not only on the amount step', () => {
    const body = handler('submitWithdraw');
    expect(body).toContain('setActionError(message)');
    expect(body).toMatch(/if \(pin \|\| biometricAuthorization\) setPinError\(message\)/);
  });

  it('the withdraw PIN step renders pinError, which is what that assertion depends on', () => {
    const at = CODE.indexOf("{mode === 'withdraw-pin' && (");
    expect(at, 'the withdraw PIN step was renamed or restructured').toBeGreaterThan(-1);
    expect(CODE.slice(at, at + 1200)).toContain('error={pinError}');
  });
});
