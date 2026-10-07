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
const PIN_STEP_UP = codeOnly(read('components/PinStepUp.tsx'));

describe('the Cards tab is behind the gate', () => {
  it('wraps the whole screen, not one panel inside it', () => {
    expect(TAB).toContain('<SectionPinGate');
    expect(TAB).toContain('</SectionPinGate>');
    const ret = TAB.slice(TAB.indexOf('return ('));
    expect(ret.slice(0, 400)).toContain('<SectionPinGate');
  });

  it('names what it protects rather than demanding authorisation for "access"', () => {
    const raw = read('app/(tabs)/cards.tsx');
    expect(raw).toMatch(/Enter your transaction PIN to see your card numbers/);
    expect(raw).not.toMatch(/authorise access|authorize access/i);
  });

  it('covers card-detail, which is where the sensitive data actually is', () => {
    const pushes = [...TAB.matchAll(/router\.push\(\{\s*pathname: '\/card-detail'/g)];
    expect(pushes.length).toBeGreaterThanOrEqual(2);
  });
});

describe('the gate protects existing cards and forced PIN resets', () => {
  it('stays open for a new customer with no PIN, but closes during a forced reset', () => {
    expect(GATE).toContain('const gated = (hasPin || pinResetRequired) && !unlocked;');
    expect(GATE).toContain('if (!gated) return <>{children}</>;');
  });

  it('never treats a server "no PIN set" response as authorization', () => {
    expect(GATE).toContain('res?.noPinSet');
    const branch = GATE.slice(GATE.indexOf('res?.noPinSet'));
    expect(branch.slice(0, 200)).not.toContain('unlock()');
    expect(branch.slice(0, 200)).toContain('Create or reset your transaction PIN');
  });
});

describe('a read-only screen cannot be bricked by the money lockout', () => {

  it('offers the device biometric, and does not spend a PIN attempt to do it', () => {
    expect(GATE).toContain('attemptBiometricUnlock');
    expect(GATE).toContain('checkBiometricAvailability');
    const biometricFn = GATE.slice(
      GATE.indexOf('const runBiometric'),
      GATE.indexOf('useEffect', GATE.indexOf('const runBiometric')),
    );
    expect(biometricFn).not.toBe('');
    expect(biometricFn, 'the biometric path must not call the PIN verifier').not.toContain(
      '/api/pin/verify',
    );
    expect(biometricFn, 'nor consume an attempt counter').not.toContain('setAttemptsLeft(0)');
    expect(biometricFn).toMatch(/if \(outcome\.unlocked\)/);
  });

  it('prompts the biometric only while this screen is focused, never from a bare mount', () => {
    expect(GATE).toContain('useFocusEffect');
    const focusEffect = GATE.slice(GATE.indexOf('useFocusEffect('), GATE.indexOf('const submit'));
    expect(focusEffect, 'the biometric must be attempted from the focus effect').toContain('runBiometric()');
    expect(focusEffect, 'and only when there is something to unlock').toContain('!gated');
    expect(focusEffect, 'and only when the device can actually do it').toContain("biometric?.available");
    expect(focusEffect).toContain('attempted.current');

    const effectStart = GATE.indexOf('let cancelled = false');
    const effectBody = GATE.slice(
      effectStart,
      GATE.indexOf('}, [canUnlockWithExistingPin, gated]', effectStart),
    );
    expect(effectBody, 'the availability effect must not summon the OS sheet').not.toContain('runBiometric');

    expect(GATE).not.toContain('autoPrompted');
    expect(GATE).not.toContain('shouldAutoPromptBiometric');
  });

  it('tells a locked-out customer the route that still works', () => {
    const locked = GATE.slice(GATE.indexOf('res?.locked'));
    expect(locked.slice(0, 900)).toContain('biometric?.available');
    expect(locked.slice(0, 900)).toMatch(/Use \$\{biometricNoun/);
    expect(locked.slice(0, 900)).not.toMatch(/card details stay hidden/);
  });

  it('hides the biometric affordance when the device has none', () => {
    expect(GATE).toMatch(/biometric\?\.available \? \(/);
  });

  it('draws the fallback INSIDE the sheet panel, where the tab bar cannot cover it', () => {
    expect(GATE).toMatch(/belowKeypad=\{/);
    expect(GATE, 'the affordance must not be a sibling of PinStepUp').not.toMatch(
      /\/>\s*\{biometric\?\.available \? \(/,
    );
    const PROMPT = codeOnly(read('components/PinStepUp.tsx'));
    expect(PROMPT).toContain('belowKeypad');
    const panelTail = PROMPT.slice(PROMPT.indexOf('{body}'));
    expect(panelTail.slice(0, 200)).toContain('{belowKeypad}');
  });

  it('names the biometric from what is enrolled, not from the platform', () => {
    expect(GATE).toContain('function biometricNoun');
    expect(GATE).toMatch(/kind === 'fingerprint'/);
    expect(GATE, 'must not hardcode a platform brand').not.toContain('Face ID');
  });

  it('keeps the PIN as a real fallback rather than replacing it', () => {
    expect(GATE).toContain('<PinStepUp');
    expect(GATE).toContain("'/api/pin/verify'");
  });
});

const SESSION = codeOnly(read('context/CardSessionContext.tsx'));

describe('the unlock is a session that survives navigation inside the section', () => {

  it('the gate reads the unlock from the session, not from its own state', () => {
    expect(GATE).toContain('useCardSession');
    expect(GATE).toMatch(/const \{ unlocked, unlock \} = useCardSession\(\)/);
    expect(GATE).toContain('const gated = (hasPin || pinResetRequired) && !unlocked;');
    expect(GATE).toContain('if (!gated) return <>{children}</>;');
  });

  it('no longer re-locks on focus loss', () => {
    expect(GATE).not.toContain('setUnlocked');
    expect(GATE).toMatch(/const \{ unlocked, unlock \} = useCardSession\(\)/);
    expect(GATE, 'the gate must not be able to lock').not.toMatch(/\block\(\)/);
    const focusEffect = GATE.slice(GATE.indexOf('useFocusEffect('));
    expect(focusEffect.slice(0, 400)).not.toContain('unlock(');
  });

  it('unlocks the session when the server confirms the PIN', () => {
    const branch = GATE.slice(GATE.indexOf('res?.valid'));
    expect(branch.slice(0, 120)).toContain('unlock()');
  });

  it('ends the session the moment the route leaves the card section', () => {
    expect(SESSION).toContain('usePathname');
    expect(SESSION).toContain('const insideSection = isCardSectionRoute(pathname);');
    const effect = SESSION.slice(SESSION.indexOf('const insideSection'));
    expect(effect).toMatch(/if \(!insideSection\) lock\(\)/);
  });

  it('counts the two modals as inside the section, so opening a card does not re-lock', () => {
    expect(SESSION).toContain("'/cards'");
    expect(SESSION).toContain("'/card-detail'");
    expect(SESSION).toContain("'/create-card'");
  });

  it('ends the session when the app leaves the foreground', () => {
    expect(SESSION).toContain("AppState.addEventListener('change'");
    const listener = SESSION.slice(SESSION.indexOf("AppState.addEventListener('change'"));
    expect(listener).toMatch(/if \(state !== 'active'\) lock\(\)/);
  });

  it('does not persist the unlock', () => {
    expect(GATE).not.toMatch(/AsyncStorage|SecureStore|setItem/);
    expect(SESSION).not.toMatch(/AsyncStorage|SecureStore|setItem|localStorage/);
  });

  it('is mounted above the navigator so a modal push cannot unmount it', () => {
    const layout = codeOnly(read('app/_layout.tsx'));
    expect(layout).toContain('CardSessionProvider');
    const provider = layout.indexOf('<CardSessionProvider>');
    const nav = layout.indexOf('<RootLayoutNav />');
    const auth = layout.indexOf('<AuthProvider>');
    expect(auth).toBeGreaterThan(-1);
    expect(provider).toBeGreaterThan(auth);
    expect(nav).toBeGreaterThan(provider);
  });
});

describe('the card section never raises an unbidden biometric sheet', () => {

  it('does not summon the biometric from the availability effect', () => {
    const effectStart = GATE.indexOf('let cancelled = false');
    const effectBody = GATE.slice(
      effectStart,
      GATE.indexOf('}, [canUnlockWithExistingPin, gated]', effectStart),
    );
    expect(effectBody).not.toContain('runBiometric');
  });

  it('has removed the auto-prompt machinery entirely', () => {
    expect(GATE).not.toContain('autoPrompted');
    expect(GATE).not.toContain('shouldAutoPromptBiometric');
    expect(GATE).not.toContain('cardGateLogic');
  });

  it('keeps a tappable biometric route as well as the automatic one', () => {
    expect(GATE).toContain('testID="section-gate-biometric"');
    expect(GATE).toMatch(/onPress=\{\(\) => void runBiometric\(\)\}/);
  });

  it('still shows the PIN pad and keeps the session route-driven', () => {
    expect(GATE).toContain('<PinStepUp');
    expect(GATE).not.toMatch(/useCardSession\(\)[\s\S]{0,40}insideSection/);
    expect(SESSION).toContain('const insideSection = isCardSectionRoute(pathname);');
  });

  it('renders the PIN pad WITHOUT a biometric scope, so no transaction step-up applies', () => {
    const at = GATE.indexOf('<PinStepUp');
    const element = GATE.slice(at, GATE.indexOf('/>', at) + 2);
    expect(element).not.toContain('biometricScope');
    expect(element).not.toContain('onBiometricAuthorized');
  });

  it('PinStepUp only auto-fires the biometric when a scope AND a handler were supplied', () => {
    expect(PIN_STEP_UP).toContain('!!biometricScope && !!onBiometricAuthorized');
    const call = PIN_STEP_UP.slice(PIN_STEP_UP.indexOf('useTxnBiometricStepUp('));
    const args = call.slice(0, call.indexOf(');') + 1);
    expect(args).toContain('enabled:');
  });
});

describe('the funding shortcut does not flash the detail screen first', () => {
  const DETAIL = codeOnly(read('app/card-detail.tsx'));

  it('shows a loading state while the fund intent resolves, not the detail view', () => {
    expect(DETAIL).toContain('resolvingFundIntent');
    expect(DETAIL).toMatch(/moneyIntent !== null \|\| viewIntent !== null/);
    expect(DETAIL).toContain('cardsQ.isLoading || resolvingFundIntent ?');
  });

  it('resolves the intent off the query, so a missing card falls through to "not found"', () => {
    const effect = DETAIL.slice(DETAIL.indexOf('fundIntentApplied.current = true'));
    expect(effect.slice(0, 500)).toContain('setResolvingFundIntent(false)');
    const guard = DETAIL.slice(DETAIL.indexOf('if (moneyIntent === null && viewIntent === null) return;'));
    expect(guard.slice(0, 120)).toContain('if (cardsQ.isLoading) return;');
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
    expect(GATE).toContain('attemptsLeft');
    expect(GATE).toMatch(/locked for 24 hours/);
  });

  it('offers no MONEY-step-up biometric shortcut', () => {
    expect(GATE, 'the money step-up biometric must not reach this gate').not.toContain(
      'biometricScope',
    );
    expect(GATE).not.toContain('onBiometricAuthorized');
    expect(GATE, 'and it must not verify a biometric server-side as an authorisation').not.toContain(
      'useTxnBiometricStepUp',
    );
    expect(GATE).toContain('attemptBiometricUnlock');
  });
});

describe('the server endpoint it leans on is rate-limited', () => {
  it('POST /api/pin/verify has its OWN limiter, not the money one', () => {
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
    const detail = codeOnly(read('app/card-detail.tsx'));
    expect(detail).not.toContain('!card.issuerHoldsPin ? null');
  });
});

describe('back goes where the customer came from', () => {
  const DETAIL = codeOnly(read('app/card-detail.tsx'));

  it('remembers which mode an intent opened', () => {
    expect(DETAIL).toContain('landedMode');
    const effect = DETAIL.slice(DETAIL.indexOf('fundIntentApplied.current = true'));
    expect(effect.slice(0, 500)).toMatch(/landedMode\.current = viewIntent/);
    expect(effect.slice(0, 500)).toMatch(/landedMode\.current = moneyIntent/);
  });

  it('leaves the screen instead of walking a hierarchy the customer skipped', () => {
    expect(DETAIL).toMatch(/if \(landedMode\.current && mode === landedMode\.current\) \{ router\.back\(\); return; \}/);
  });

  it('checks the landing mode BEFORE the hierarchy fall-throughs', () => {
    const landing = DETAIL.indexOf('mode === landedMode.current');
    const fallthrough = DETAIL.indexOf("setMode('settings');\n      return;");
    expect(landing).toBeGreaterThan(-1);
    expect(fallthrough).toBeGreaterThan(-1);
    expect(landing).toBeLessThan(fallthrough);
  });

  it('still steps back through a PIN flow rather than abandoning it', () => {
    const landing = DETAIL.indexOf('mode === landedMode.current');
    for (const earlier of ["if (mode === 'fund-pin')", "if (mode === 'withdraw-pin')", "if (mode === 'controls-pin')"]) {
      expect(DETAIL.indexOf(earlier), earlier).toBeLessThan(landing);
    }
  });

  it('opens the reveal behind its PIN gate, not already revealed', () => {
    expect(DETAIL).toMatch(/case 'reveal':[\s\S]{0,200}return 'reveal-pin'/);
  });
});
