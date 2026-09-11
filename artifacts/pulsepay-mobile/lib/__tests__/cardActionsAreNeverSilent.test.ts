/**
 * No card money action fails silently.
 *
 * ## The report
 *
 * *"I am been restricted for transaction but I did transaction on card, it was silent, no message or
 * anything — I don't know whether because I am restricted."*
 *
 * `submitWithdraw` was the one money action whose catch did not begin with `handlePinFailure`. Every
 * other one does. So a server `ACCOUNT_LOCKED` never reached the dialog explaining that money-out is
 * paused; it fell through to the generic branch and was written to `actionError` — which the
 * `withdraw-pin` step does not render (it renders `pinError`). The message was set into a state
 * nothing was displaying, so the customer entered four digits and the screen sat there.
 *
 * That is a whole class of bug rather than one line: any handler that writes an error to the wrong
 * state, or forgets the classifier, produces the same silence. These tests are structural for that
 * reason — they read the screen and assert the shape, because a unit test of one function would not
 * have caught the one function that was missing the call.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SCREEN = readFileSync(join(__dirname, '..', '..', 'app', 'card-detail.tsx'), 'utf8');
/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
const CODE = codeOnly(SCREEN);

/** The body of a named async handler on this screen, up to its closing `};`. */
const handler = (name: string): string => {
  const at = CODE.indexOf(`const ${name} = async (`);
  expect(at, `${name} not found — it was renamed`).toBeGreaterThan(-1);
  const end = CODE.indexOf('\n  };', at);
  expect(end, `could not find the end of ${name}`).toBeGreaterThan(at);
  return CODE.slice(at, end);
};

/**
 * Every action that authorises with the transaction PIN.
 *
 * `submitWithdraw` is listed first because it is the one that was broken; the others are here so the
 * next handler added cannot quietly omit the classifier either.
 */
const PIN_AUTHORISED_ACTIONS = [
  'submitWithdraw',
  'submitFund',
  'submitTerminate',
] as const;

describe('every PIN-authorised card action classifies PIN failures', () => {
  for (const name of PIN_AUTHORISED_ACTIONS) {
    it(`${name} calls handlePinFailure in its catch`, () => {
      const body = handler(name);
      /*
       * `handlePinFailure` is what turns ACCOUNT_LOCKED into the "Money-out is paused" dialog, and
       * WRONG_PIN into an attempts-remaining message. Without it a lockout is indistinguishable from
       * nothing happening.
       */
      expect(body, `${name} must classify PIN failures`).toContain('handlePinFailure(err)');
      // And it must run BEFORE the generic fallback, or the generic message wins.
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
    /*
     * A dialog, not an inline error. A lockout closes the keypad — `resetPinState()` — so an inline
     * message would be unmounted with the step that was showing it, which is the same silence by a
     * different route.
     */
    const locked = body.slice(body.indexOf("code === 'ACCOUNT_LOCKED'"));
    expect(locked).toContain('resetPinState()');
    expect(locked).toContain('setDialog(');
  });
});

describe('an error reaches the step the customer is actually on', () => {
  it('withdrawal surfaces the failure on the PIN step, not only on the amount step', () => {
    /*
     * The precise silent-failure shape: the `withdraw-pin` step renders `pinError`, and the catch wrote
     * only `actionError`. Both are set now, so going back from the keypad does not lose the reason.
     */
    const body = handler('submitWithdraw');
    expect(body).toContain('setActionError(message)');
    expect(body).toMatch(/if \(pin \|\| biometricAuthorization\) setPinError\(message\)/);
  });

  it('the withdraw PIN step renders pinError, which is what that assertion depends on', () => {
    /*
     * If this ever changes to `actionError`, the test above is measuring the wrong thing.
     *
     * Anchored on the JSX form specifically. `mode === 'withdraw-pin'` also appears in a `setMode`
     * guard earlier in the file, and matching that one asserted nothing about what is rendered.
     */
    const at = CODE.indexOf("{mode === 'withdraw-pin' && (");
    expect(at, 'the withdraw PIN step was renamed or restructured').toBeGreaterThan(-1);
    expect(CODE.slice(at, at + 1200)).toContain('error={pinError}');
  });
});
