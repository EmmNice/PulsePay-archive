/**
 * The card section asks for the transaction PIN before it opens.
 *
 * ## What was asked for, and what I built instead the first time
 *
 * The request, twice: *"when you enter card section, before it opens, you must put your
 * transaction PIN — for people that have already added transaction pin."*
 *
 * The first response to that was to audit the money-moving card ENDPOINTS and gate those,
 * on the argument that a view-level gate is not a security boundary. The endpoints did need
 * gating and that work stands, but it was not what was asked for, and the argument answered a
 * question about security when the request was about privacy. Somebody holding your unlocked
 * phone is a real adversary, and against them a screen that will not open is the whole
 * defence — they have a screen, not a scripting environment.
 *
 * ## Two things this file keeps honest
 *
 * **1. The gate exists and cannot be softened into nothing.** A blanket gate was deleted from
 * web once with two recorded objections — that a prompt naming no action trains people to
 * type their PIN whenever a screen asks, and that a client-side branch is worthless. Both are
 * addressed rather than ignored: the prompt names what is behind it, and the server gates on
 * `/reveal`, `/fund`, `/withdraw` and terminate are untouched and remain the real controls.
 *
 * **2. The card PIN is a different thing, and is NGN-only.** Also from the same instruction:
 * *"I didn't say build a card PIN — Swerv rules don't accept USD PIN, only NGN."* That was
 * already correct in the code, and these assertions stop it drifting: the issuer holds a PIN
 * for Verve naira cards and has no PIN API at all for USD, so the option must never be
 * offered on a dollar card.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (relative: string) => readFileSync(join(__dirname, '..', '..', relative), 'utf8');
const codeOnly = (text: string) =>
  text
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

const GATE = codeOnly(read('components/SectionPinGate.tsx'));
const TAB = codeOnly(read('app/(tabs)/cards.tsx'));

describe('the Cards tab is behind the gate', () => {
  it('wraps the whole screen, not one panel inside it', () => {
    expect(TAB).toContain('<SectionPinGate');
    expect(TAB).toContain('</SectionPinGate>');
    // The gate must open before the content, so it is the outermost element of the return.
    const ret = TAB.slice(TAB.indexOf('return ('));
    expect(ret.slice(0, 400)).toContain('<SectionPinGate');
  });

  it('names what it protects rather than demanding authorisation for "access"', () => {
    /*
     * The objection that got the previous gate deleted, and the reason it is answered here
     * rather than argued with: a PIN prompt that names no action is how customers learn to
     * type their PIN whenever a screen asks, which is the habit phishing relies on.
     */
    const raw = read('app/(tabs)/cards.tsx');
    expect(raw).toMatch(/Enter your transaction PIN to see your card numbers/);
    expect(raw).not.toMatch(/authorise access|authorize access/i);
  });

  it('covers card-detail, which is where the sensitive data actually is', () => {
    /*
     * Gating a tab means nothing if the screen holding the card number, the CVV and the spend
     * controls has another way in. It does not: every route to it starts here.
     */
    const pushes = [...TAB.matchAll(/router\.push\(\{\s*pathname: '\/card-detail'/g)];
    expect(pushes.length).toBeGreaterThanOrEqual(2);
  });
});

describe('the gate only applies to customers who have a PIN', () => {
  it('renders the section untouched when no PIN is set', () => {
    /*
     * As instructed — and it is the only safe behaviour. Gating a section behind a PIN that
     * does not exist locks a customer out of their own cards with nothing to type.
     */
    expect(GATE).toContain('if (!hasPin || unlocked) return <>{children}</>;');
  });

  it('treats a server "no PIN set" as open, not as a failure', () => {
    // A stale profile cache after the PIN was cleared elsewhere must not become a dead end.
    expect(GATE).toContain('noPinSet');
    const branch = GATE.slice(GATE.indexOf('res?.noPinSet'));
    expect(branch.slice(0, 200)).toContain('setUnlocked(true)');
  });
});

describe('it means "on entry", not "once per launch"', () => {
  it('re-locks when the section loses focus', () => {
    /*
     * The distinction that makes this match the request. Under a tab navigator the screen
     * stays mounted after you navigate away, so without a reset the gate would ask once per
     * app launch. The cleanup returned from `useFocusEffect` is what makes re-entering ask
     * again — and being tied to navigation rather than a timer is also why the app-lock
     * duration cannot weaken it.
     */
    expect(GATE).toContain('useFocusEffect');
    const effect = GATE.slice(GATE.indexOf('useFocusEffect'));
    const body = effect.slice(0, effect.indexOf('}, []),'));
    expect(body).toContain('setUnlocked(false)');
  });

  it('does not persist the unlock', () => {
    // Anything durable would turn "on entry" into "once, ever".
    expect(GATE).not.toMatch(/AsyncStorage|SecureStore|setItem/);
  });
});

describe('the PIN is checked by the server and cannot be bypassed on the device', () => {
  it('posts to the standalone verify endpoint', () => {
    expect(GATE).toContain("api.post<");
    expect(GATE).toContain("'/api/pin/verify'");
  });

  it('never compares the PIN to anything held locally', () => {
    for (const bad of ['AsyncStorage', 'SecureStore', 'bcrypt', 'transferPinHash']) {
      expect(GATE, `${bad} must not appear in a client-side gate`).not.toContain(bad);
    }
  });

  it('surfaces the attempt count, because a wrong entry costs one of four', () => {
    /*
     * Four wrong entries lock money-out for 24 hours. A gate that hides that turns a
     * mistyped PIN on a *view* screen into a customer who cannot transfer, with no warning.
     */
    expect(GATE).toContain('attemptsLeft');
    expect(GATE).toMatch(/locked for 24 hours/);
  });

  it('offers no biometric shortcut', () => {
    /*
     * `PinStepUp` supports `biometricScope` and it is deliberately not passed. The instruction
     * was that the transaction PIN opens this; Face ID is the app-lock convenience that the
     * transaction PIN is specifically meant to sit above.
     */
    expect(GATE).not.toContain('biometricScope');
    expect(GATE).not.toContain('onBiometricAuthorized');
  });
});

describe('the server endpoint it leans on is rate-limited', () => {
  it('POST /api/pin/verify has its OWN limiter, not the money one', () => {
    /*
     * This asserted `financialLimiter`, and that was a bug shipped with the gate.
     *
     * `financialLimiter` is a SINGLE SHARED BUCKET — 10 requests per minute across every money
     * route. This gate calls verify on every entry to the Cards tab, so a customer moving around
     * their cards spent the money allowance on view traffic, and the next fund or withdrawal was
     * refused. It was reported as the PIN screen not responding, which is precisely what a rate
     * limit looks like from the outside.
     *
     * The endpoint still needs A limiter — it spends transfer-PIN attempts, so unlimited it is a
     * lockout vector against the account's own owner. It needs a SEPARATE one: a view gate and a
     * wallet debit must not draw on one allowance.
     */
    const routes = readFileSync(
      join(__dirname, '..', '..', '..', 'api-server', 'src', 'routes', 'routes.ts'),
      'utf8',
    );
    expect(routes).toContain('app.post("/api/pin/verify", pinVerifyLimiter,');
    expect(routes, 'must not share the money-route bucket').not.toContain(
      'app.post("/api/pin/verify", financialLimiter,',
    );
  });
});

describe('web gets the same gate', () => {
  const WEB = codeOnly(
    readFileSync(
      join(__dirname, '..', '..', '..', 'pulsepay-web', 'src', 'pages', 'VirtualCards.tsx'),
      'utf8',
    ),
  );

  it('holds the page shut for a customer with a PIN', () => {
    expect(WEB).toContain('if (hasPin && !cardsUnlocked) {');
    expect(WEB).toContain('<CardSectionPinGate');
  });

  it('gates before any of the per-screen early returns', () => {
    /*
     * The page returns early for detail, fund, withdraw, card-pin, controls and merchants. A
     * gate placed after any of those would leave that screen reachable — which is precisely
     * the kind of hole a "restored" gate ships with.
     */
    const component = WEB.slice(WEB.indexOf('export default function VirtualCards()'));
    expect(component.indexOf('if (hasPin && !cardsUnlocked)')).toBeLessThan(
      component.indexOf('if (view.screen === "merchants")'),
    );
  });

  it('does not persist the unlock either', () => {
    const gate = WEB.slice(WEB.indexOf('function CardSectionPinGate'));
    const body = gate.slice(0, gate.indexOf('function CardNotifications'));
    expect(body).not.toMatch(/localStorage|sessionStorage/);
  });
});

describe('the CARD PIN is a separate thing, and stays NGN-only', () => {
  /*
   * "I didn't say build a card PIN — Swerv rules don't accept USD PIN, only NGN."
   *
   * Already true, and pinned here so it cannot drift. Swerv have confirmed there is no
   * PIN-management API for USD virtual cards; those are card-not-present products. Offering
   * the option on a dollar card walks a customer through choosing and confirming a PIN that no
   * terminal will ever validate.
   */
  it('the server decides, from the currency and the issuer', () => {
    const routes = readFileSync(
      join(__dirname, '..', '..', '..', 'api-server', 'src', 'routes', 'routes.ts'),
      'utf8',
    );
    expect(routes).toContain('issuerHoldsPin: cardAdapter.cardPinSupported({');
    const call = routes.slice(routes.indexOf('issuerHoldsPin: cardAdapter.cardPinSupported({'));
    expect(call.slice(0, 220)).toContain('currency: card.currency');
  });

  it('mobile hides the Card PIN row when the issuer holds no PIN', () => {
    const detail = codeOnly(read('app/card-detail.tsx'));
    expect(detail).toContain('card.issuerHoldsPin === false ? null : (');
  });

  it('checks for `=== false`, so a mid-deploy response cannot hide a working feature', () => {
    /*
     * Not `!card.issuerHoldsPin`. A server mid-deploy omits the field, and `undefined` would
     * then hide the Card PIN option on a naira card where it genuinely works.
     */
    const detail = codeOnly(read('app/card-detail.tsx'));
    expect(detail).not.toContain('!card.issuerHoldsPin ? null');
  });
});
