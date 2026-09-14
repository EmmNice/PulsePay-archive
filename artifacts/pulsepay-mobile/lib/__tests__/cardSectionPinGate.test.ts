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
const PIN_STEP_UP = codeOnly(read('components/PinStepUp.tsx'));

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
     *
     * The condition was inline as `if (!hasPin || unlocked) return <>{children}</>;`. It is now
     * named, because the biometric effect has to consult it BEFORE this early return: hooks run
     * whatever the component renders, so an unnamed condition meant an already-unlocked section
     * raised a Face ID sheet on every mount. Same two clauses, same outcome.
     */
    expect(GATE).toContain('const gated = hasPin && !unlocked;');
    expect(GATE).toContain('if (!gated) return <>{children}</>;');
  });

  it('treats a server "no PIN set" as open, not as a failure', () => {
    // A stale profile cache after the PIN was cleared elsewhere must not become a dead end.
    expect(GATE).toContain('noPinSet');
    const branch = GATE.slice(GATE.indexOf('res?.noPinSet'));
    expect(branch.slice(0, 200)).toContain('unlock()');
  });
});

describe('a read-only screen cannot be bricked by the money lockout', () => {
  /*
   * ── The reported defect ──────────────────────────────────────────────────────
   *
   * *"I can't still access transactions"*, with a screenshot of this gate reading "Your PIN is
   * locked for 24 hours — card details stay hidden until then."
   *
   * Four mistyped digits on a screen that only DISPLAYS things cost the customer their card list,
   * their card details and their card transactions for a day. The 24-hour lock exists to stop a
   * thief brute-forcing four digits and MOVING money; spending its budget on a view screen buys no
   * protection against that attacker — the server gates on /reveal, /fund, /withdraw and card
   * termination are what stop them — and it is the customer who pays.
   *
   * The gate's own stated threat is somebody holding the unlocked handset. The handset's biometric
   * is the instrument for that, and a typed PIN never was: a shoulder-surfer is the one attacker who
   * beats a PIN by watching.
   */

  it('offers the device biometric, and does not spend a PIN attempt to do it', () => {
    expect(GATE).toContain('attemptBiometricUnlock');
    expect(GATE).toContain('checkBiometricAvailability');
    /*
     * The property that matters: the biometric path must not touch the server's PIN verifier. If it
     * did, a failed face scan would consume one of four attempts and the fix would be cosmetic.
     */
    const biometricFn = GATE.slice(
      GATE.indexOf('const runBiometric'),
      GATE.indexOf('useEffect', GATE.indexOf('const runBiometric')),
    );
    expect(biometricFn).not.toBe('');
    expect(biometricFn, 'the biometric path must not call the PIN verifier').not.toContain(
      '/api/pin/verify',
    );
    expect(biometricFn, 'nor consume an attempt counter').not.toContain('setAttemptsLeft(0)');
    // And it opens the section only on an affirmative OS success.
    expect(biometricFn).toMatch(/if \(outcome\.unlocked\)/);
  });

  it('prompts the biometric only while this screen is focused, never from a bare mount', () => {
    /*
     * ── THE REQUIREMENT, AND WHY IT MOVED ──────────────────────────────────────
     *
     * Asked for directly: *"all biometric and pin should be one on the platform for any transaction
     * then pin should be fallback like standard how all this big finicial institutions operate"* —
     * i.e. the fingerprint/face sheet comes up when you open the protected section and the PIN sits
     * under it. An earlier round had removed the auto-prompt outright, which then read as the
     * biometric having been deleted: *"they is no fingerprint or face ID again as i went to card
     * tap"*.
     *
     * The original complaint was never that the sheet appeared — it was that it appeared on HOME.
     * `useScreenInstance` remounts the Cards subtree when the customer LEAVES the section, so a
     * mount-driven attempt fired over whatever screen they had moved to.
     *
     * FOCUS is what separates the wanted case from the bug, so that is what this asserts:
     *   • the attempt lives in `useFocusEffect` — a remount behind the customer's back is unfocused
     *     and therefore silent;
     *   • the availability effect still never fires the sheet;
     *   • the attempt is once per mount, so regaining focus cannot re-summon a dismissed dialog.
     */
    expect(GATE).toContain('useFocusEffect');
    const focusEffect = GATE.slice(GATE.indexOf('useFocusEffect('), GATE.indexOf('const submit'));
    expect(focusEffect, 'the biometric must be attempted from the focus effect').toContain('runBiometric()');
    expect(focusEffect, 'and only when there is something to unlock').toContain('!gated');
    expect(focusEffect, 'and only when the device can actually do it').toContain("biometric?.available");
    // Once per mount: a ref, checked and set before the attempt.
    expect(focusEffect).toContain('attempted.current');

    // The availability effect remains detection-only — it must never summon the OS sheet.
    const effectStart = GATE.indexOf('let cancelled = false');
    const effectBody = GATE.slice(effectStart, GATE.indexOf('}, [gated]', effectStart));
    expect(effectBody, 'the availability effect must not summon the OS sheet').not.toContain('runBiometric');

    // The old route-sniffing machinery stays gone; focus is the signal now.
    expect(GATE).not.toContain('autoPrompted');
    expect(GATE).not.toContain('shouldAutoPromptBiometric');
  });

  it('tells a locked-out customer the route that still works', () => {
    /*
     * "card details stay hidden until then" was a dead end presented as a fact. It is still the
     * right message when the PIN is genuinely the only way in, so both branches must exist — the
     * bug was having only the hopeless one.
     */
    const locked = GATE.slice(GATE.indexOf('res?.locked'));
    expect(locked.slice(0, 900)).toContain('biometric?.available');
    // Names the route that works. The wording is now short deliberately: this error renders between
    // the dots and the keypad, and a three-line message pushed the biometric link — the only way in
    // for this customer — under the tab bar.
    expect(locked.slice(0, 900)).toMatch(/Use \$\{biometricNoun/);
    /*
     * And it must NOT claim the cards are hidden. The 24-hour lock restricts money-out; it does not
     * restrict looking at your own cards, which is the whole point of the read-only verify path.
     */
    expect(locked.slice(0, 900)).not.toMatch(/card details stay hidden/);
  });

  it('hides the biometric affordance when the device has none', () => {
    // An unlock button that cannot work is worse than no button, which is why availability
    // distinguishes not_enrolled from no_hardware in lib/appLock.ts.
    expect(GATE).toMatch(/biometric\?\.available \? \(/);
  });

  it('draws the fallback INSIDE the sheet panel, where the tab bar cannot cover it', () => {
    /*
     * Reported as the biometric having disappeared: *"they is no fingerprint or face ID again as i
     * went to card tap"*. It had not been removed — it was rendered as a SIBLING after `PinStepUp`,
     * whose root is `flex: 1`. The sibling therefore got the last strip of the screen, which is
     * exactly where `(tabs)/_layout.tsx` floats the tab bar (`tabBarStyle: { position: 'absolute' }`).
     * The button was drawn underneath it: invisible and untappable, on the one screen where it is the
     * only way in for a customer whose PIN is locked.
     *
     * `belowKeypad` renders inside the panel, above the reserved `sheetBottomInset`, so it clears the
     * bar by construction rather than by luck.
     */
    expect(GATE).toMatch(/belowKeypad=\{/);
    expect(GATE, 'the affordance must not be a sibling of PinStepUp').not.toMatch(
      /\/>\s*\{biometric\?\.available \? \(/,
    );
    // And the slot exists in the prompt, inside the panel rather than after it.
    const PROMPT = codeOnly(read('components/PinStepUp.tsx'));
    expect(PROMPT).toContain('belowKeypad');
    const panelTail = PROMPT.slice(PROMPT.indexOf('{body}'));
    expect(panelTail.slice(0, 200)).toContain('{belowKeypad}');
  });

  it('names the biometric from what is enrolled, not from the platform', () => {
    /*
     * "Face ID" on an Android with only a fingerprint reader sends the customer looking for a
     * feature they do not have.
     */
    expect(GATE).toContain('function biometricNoun');
    expect(GATE).toMatch(/kind === 'fingerprint'/);
    expect(GATE, 'must not hardcode a platform brand').not.toContain('Face ID');
  });

  it('keeps the PIN as a real fallback rather than replacing it', () => {
    /*
     * A device with no enrolled biometric must still be able to open the section, so the PIN pad
     * cannot be conditional on the biometric being unavailable — it is always there.
     */
    expect(GATE).toContain('<PinStepUp');
    expect(GATE).toContain("'/api/pin/verify'");
  });
});

const SESSION = codeOnly(read('context/CardSessionContext.tsx'));

describe('the unlock is a session that survives navigation inside the section', () => {
  /*
   * ── The reported defect, pinned ────────────────────────────────────────────
   *
   * `card-detail` and `create-card` are root-stack modals — siblings of the `(tabs)`
   * navigator — so tapping a card blurs the Cards tab. The gate used to own the unlock as
   * local state and re-lock on that blur via `useFocusEffect`, so the PIN was demanded again
   * on every card opened and every return to the list. These assertions describe the contract
   * that replaces it and fail if the old focus-based re-lock comes back.
   */

  it('the gate reads the unlock from the session, not from its own state', () => {
    expect(GATE).toContain('useCardSession');
    expect(GATE).toMatch(/const \{ unlocked, unlock \} = useCardSession\(\)/);
    // See the note in "renders the section untouched" for why this is named rather than inline.
    expect(GATE).toContain('const gated = hasPin && !unlocked;');
    expect(GATE).toContain('if (!gated) return <>{children}</>;');
  });

  it('no longer re-locks on focus loss', () => {
    /*
     * The bug was `useFocusEffect` RE-LOCKING on the tab's blur, which a modal push over it causes —
     * so the PIN was demanded again on every card opened.
     *
     * The gate now uses `useFocusEffect` again, for a different job: deciding when it is legitimate
     * to OFFER the biometric (see "prompts only while this screen is focused"). That is safe and the
     * re-lock is not, so the assertion is about locking rather than about the hook. The gate holds no
     * lock of its own — it destructures only `unlocked` and `unlock` — and the session, keyed on the
     * route, is the only thing that ends a session.
     */
    expect(GATE).not.toContain('setUnlocked');
    // No lock is reachable from the gate at all: it never takes one from the session.
    expect(GATE).toMatch(/const \{ unlocked, unlock \} = useCardSession\(\)/);
    expect(GATE, 'the gate must not be able to lock').not.toMatch(/\block\(\)/);
    // And nothing in the focus effect touches the session's state.
    const focusEffect = GATE.slice(GATE.indexOf('useFocusEffect('));
    expect(focusEffect.slice(0, 400)).not.toContain('unlock(');
  });

  it('unlocks the session when the server confirms the PIN', () => {
    const branch = GATE.slice(GATE.indexOf('res?.valid'));
    expect(branch.slice(0, 120)).toContain('unlock()');
  });

  it('ends the session the moment the route leaves the card section', () => {
    /*
     * Requirement 3: leaving the section re-locks. Driven by the route, not by focus — a push
     * to `/card-detail` stays inside the section and must NOT lock, which is the distinction
     * the old `useFocusEffect` could not draw.
     */
    expect(SESSION).toContain('usePathname');
    /*
     * The route decides, via `isCardSectionRoute`. It is now read once into `insideSection` and the
     * lock effect keys off that boolean — the same predicate, factored so the value the provider
     * hands the gate and the value the lock effect uses cannot disagree.
     */
    expect(SESSION).toContain('const insideSection = isCardSectionRoute(pathname);');
    const effect = SESSION.slice(SESSION.indexOf('const insideSection'));
    expect(effect).toMatch(/if \(!insideSection\) lock\(\)/);
  });

  it('counts the two modals as inside the section, so opening a card does not re-lock', () => {
    // If either of these were missing, opening a card or creating one would read as "left the
    // section" and re-prompt — exactly the defect, in a different disguise.
    expect(SESSION).toContain("'/cards'");
    expect(SESSION).toContain("'/card-detail'");
    expect(SESSION).toContain("'/create-card'");
  });

  it('ends the session when the app leaves the foreground', () => {
    // Requirement 4: backgrounding or closing re-locks.
    expect(SESSION).toContain("AppState.addEventListener('change'");
    const listener = SESSION.slice(SESSION.indexOf("AppState.addEventListener('change'"));
    expect(listener).toMatch(/if \(state !== 'active'\) lock\(\)/);
  });

  it('does not persist the unlock', () => {
    /*
     * In-memory only, in BOTH the gate and the session. Anything durable would survive the app
     * being closed, which is precisely the "re-lock on close" requirement inverted — and it
     * would turn "unlocked for this visit" into "unlocked until someone clears it".
     */
    expect(GATE).not.toMatch(/AsyncStorage|SecureStore|setItem/);
    expect(SESSION).not.toMatch(/AsyncStorage|SecureStore|setItem|localStorage/);
  });

  it('is mounted above the navigator so a modal push cannot unmount it', () => {
    const layout = codeOnly(read('app/_layout.tsx'));
    expect(layout).toContain('CardSessionProvider');
    // Inside AuthProvider (clears on sign-out) and wrapping the navigator (survives the modal).
    const provider = layout.indexOf('<CardSessionProvider>');
    const nav = layout.indexOf('<RootLayoutNav />');
    const auth = layout.indexOf('<AuthProvider>');
    expect(auth).toBeGreaterThan(-1);
    expect(provider).toBeGreaterThan(auth);
    expect(nav).toBeGreaterThan(provider);
  });
});

describe('the card section never raises an unbidden biometric sheet', () => {
  /*
   * ── The reported defect, and its final resolution ────────────────────────────
   *
   * First report: the fingerprint sheet appeared on Home after leaving Cards. Second report: the
   * biometric is "still there" and shows "Powered by Knox" — the Samsung OS dialog, which the
   * auto-prompt raised unbidden every time the section opened.
   *
   * The earlier fix guarded the auto-prompt on the current route so it could not fire on Home. The
   * final fix is simpler and is what was actually wanted: there is NO auto-prompt at all. The PIN
   * pad is shown on entry (the original request); the biometric is an optional button. With nothing
   * firing automatically, the "wrong screen" bug is not merely guarded — it is impossible.
   */

  it('does not summon the biometric from the availability effect', () => {
    /*
     * The attempt belongs to the FOCUS effect, not to a plain mount effect — that distinction is the
     * whole difference between "prompts when you open Cards" (wanted) and "prompts on Home after you
     * leave Cards" (the bug). The availability effect keys on `[gated]`, runs on mount whether or not
     * the screen is in front of the customer, and must therefore only DETECT.
     */
    const effectStart = GATE.indexOf('let cancelled = false');
    const effectBody = GATE.slice(effectStart, GATE.indexOf('}, [gated]', effectStart));
    expect(effectBody).not.toContain('runBiometric');
  });

  it('has removed the auto-prompt machinery entirely', () => {
    expect(GATE).not.toContain('autoPrompted');
    expect(GATE).not.toContain('shouldAutoPromptBiometric');
    expect(GATE).not.toContain('cardGateLogic');
  });

  it('keeps a tappable biometric route as well as the automatic one', () => {
    /*
     * Both routes have to exist. The automatic attempt covers the ordinary case; the button covers
     * the customer who cancelled the OS sheet, and it is the ONLY way in for a customer whose
     * transaction PIN is locked for 24 hours — see the "read-only screen cannot be bricked" tests.
     */
    expect(GATE).toContain('testID="section-gate-biometric"');
    expect(GATE).toMatch(/onPress=\{\(\) => void runBiometric\(\)\}/);
  });

  it('still shows the PIN pad and keeps the session route-driven', () => {
    // The gate stopped consuming `insideSection`; the SESSION still uses it for the re-lock.
    expect(GATE).toContain('<PinStepUp');
    expect(GATE).not.toMatch(/useCardSession\(\)[\s\S]{0,40}insideSection/);
    expect(SESSION).toContain('const insideSection = isCardSectionRoute(pathname);');
  });

  /*
   * ── The real cause the earlier fix missed ────────────────────────────────────
   *
   * The gate stopped auto-prompting, but the PIN pad it renders — `PinStepUp` — did not. PinStepUp
   * runs `useTxnBiometricStepUp`, which auto-fires the transaction biometric on mount, and its
   * `enabled` flag defaults to true. So the bare card-gate PIN pad still summoned the OS sheet, and
   * because the Cards subtree is force-remounted whenever the customer leaves the section, the fresh
   * PinStepUp re-fired the sheet behind Home — the exact "fingerprint keeps showing on Home" report.
   *
   * The fix: the step-up biometric only runs when the prompt genuinely opted in, i.e. it was given
   * BOTH a scope and an authorized-callback. The card gate supplies neither, so it is keypad-only.
   */
  it('renders the PIN pad WITHOUT a biometric scope, so no transaction step-up applies', () => {
    // Find the gate's <PinStepUp …/> element and assert it passes no biometricScope/handler.
    const at = GATE.indexOf('<PinStepUp');
    const element = GATE.slice(at, GATE.indexOf('/>', at) + 2);
    expect(element).not.toContain('biometricScope');
    expect(element).not.toContain('onBiometricAuthorized');
  });

  it('PinStepUp only auto-fires the biometric when a scope AND a handler were supplied', () => {
    // The guard that makes a bare PIN pad (the gate) keypad-only. Without it, useTxnBiometricStepUp
    // defaults enabled:true and throws the OS sheet on mount for every PinStepUp everywhere.
    expect(PIN_STEP_UP).toContain('!!biometricScope && !!onBiometricAuthorized');
    // The hook call must carry that enabled flag.
    const call = PIN_STEP_UP.slice(PIN_STEP_UP.indexOf('useTxnBiometricStepUp('));
    const args = call.slice(0, call.indexOf(');') + 1);
    expect(args).toContain('enabled:');
  });
});

describe('the funding shortcut does not flash the detail screen first', () => {
  const DETAIL = codeOnly(read('app/card-detail.tsx'));

  it('shows a loading state while the fund intent resolves, not the detail view', () => {
    /*
     * `intent=fund` cannot be applied in `useState`'s initialiser because usability is not
     * known until the card list loads. Applying it in an effect renders `detail` once before
     * flipping to `fund` — the reported "flashes another place before it enters where I want
     * it to go". The fix shows a spinner across that window instead of the wrong screen.
     */
    expect(DETAIL).toContain('resolvingFundIntent');
    /*
     * Covers every intent the Cards tab can send, not just funding: withdraw, and the management
     * rows (`transactions`, `card-controls`). All of them are reached ONLY from that tab, so any one
     * of them left out would flash the detail screen before arriving where the customer asked to go.
     */
    expect(DETAIL).toMatch(/moneyIntent !== null \|\| viewIntent !== null/);
    expect(DETAIL).toContain('cardsQ.isLoading || resolvingFundIntent ?');
  });

  it('resolves the intent off the query, so a missing card falls through to "not found"', () => {
    /*
     * Resolved on `cardsQ.isLoading`, not on `card`: a card id that is not in the list must
     * still clear the resolving state so the render reaches "Card not found." rather than
     * spinning forever.
     */
    const effect = DETAIL.slice(DETAIL.indexOf('fundIntentApplied.current = true'));
    // Window widened as the effect grew to branch on the management intents as well as the money ones.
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
    /*
     * Four wrong entries lock money-out for 24 hours. A gate that hides that turns a
     * mistyped PIN on a *view* screen into a customer who cannot transfer, with no warning.
     *
     * Still true, and still the PIN path's honest disclosure — the biometric route added above does
     * not change what typing a wrong PIN costs, it only means the customer is no longer forced to
     * risk it in order to look at their own cards.
     */
    expect(GATE).toContain('attemptsLeft');
    expect(GATE).toMatch(/locked for 24 hours/);
  });

  it('offers no MONEY-step-up biometric shortcut', () => {
    /*
     * ── HALF OF THIS ASSERTION WAS OVERRULED, AND HALF OF IT MATTERS MORE THAN EVER ──
     *
     * It read "offers no biometric shortcut", and its reasoning was: *"the instruction was that the
     * transaction PIN opens this; Face ID is the app-lock convenience that the transaction PIN is
     * specifically meant to sit above."*
     *
     * That ordering is right for AUTHORISING MONEY and backwards for CONCEALING INFORMATION. The
     * PIN sits above device unlock when money moves, because possession of a handset must not be
     * enough to spend from it. But this gate's own threat model is possession of the handset — and
     * the cost of the PIN being the only route was reported by the owner: four mistyped digits on a
     * read-only screen locked them out of their card list and card transactions for 24 hours.
     * `a read-only screen cannot be bricked by the money lockout` above now covers that.
     *
     * What survives, and is the reason this test is rewritten rather than deleted: the two
     * biometrics are not the same thing and only one of them belongs here.
     *
     *   - `biometricScope` / `onBiometricAuthorized` on `PinStepUp` is the SERVER-VERIFIED
     *     biometric step-up for money. Wiring it here would put a face scan on the path that
     *     authorises debits, which is what the original objection was actually protecting against.
     *     Still forbidden.
     *   - `attemptBiometricUnlock` is LOCAL device unlock — the same primitive `AppLockGate` uses
     *     to open the entire application. Used here, for a screen that only displays.
     *
     * Getting these two confused is how "let them see their cards" would quietly become "let a
     * fingerprint move money", so the distinction is asserted rather than left to a comment.
     */
    expect(GATE, 'the money step-up biometric must not reach this gate').not.toContain(
      'biometricScope',
    );
    expect(GATE).not.toContain('onBiometricAuthorized');
    expect(GATE, 'and it must not verify a biometric server-side as an authorisation').not.toContain(
      'useTxnBiometricStepUp',
    );
    // The local device unlock, which is a different mechanism with a different purpose.
    expect(GATE).toContain('attemptBiometricUnlock');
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


describe('back goes where the customer came from', () => {
  // Its own copy: the one above is scoped to the describe that declares it.
  const DETAIL = codeOnly(read('app/card-detail.tsx'));

  /*
   * The reported bug: backing out of the card section landed somewhere the customer had never been.
   *
   * The detail screen walks its own hierarchy on back — `card-controls` returns to `settings`,
   * everything else to `detail`. Correct for somebody who arrived through those screens. Wrong for
   * somebody who arrived from the Cards tab, because its management rows open these modes DIRECTLY
   * through `intent`: tap "Transactions" and back dropped you on the card detail screen, tap
   * "Card Details" and back dropped you on Card Settings. Neither was on their path.
   */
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
    /*
     * Ordering is the whole fix. `setMode('settings')` for `card-controls` sits below; if that ran
     * first the customer would still be sent to a screen they never opened.
     */
    const landing = DETAIL.indexOf('mode === landedMode.current');
    const fallthrough = DETAIL.indexOf("setMode('settings');\n      return;");
    expect(landing).toBeGreaterThan(-1);
    expect(fallthrough).toBeGreaterThan(-1);
    expect(landing).toBeLessThan(fallthrough);
  });

  it('still steps back through a PIN flow rather than abandoning it', () => {
    /*
     * The landing check must not swallow the flows that deliberately step backwards — a mistyped
     * card-PIN confirmation returns to the previous stage rather than throwing the PIN away, and
     * those checks sit above it.
     */
    const landing = DETAIL.indexOf('mode === landedMode.current');
    for (const earlier of ["if (mode === 'fund-pin')", "if (mode === 'withdraw-pin')", "if (mode === 'controls-pin')"]) {
      expect(DETAIL.indexOf(earlier), earlier).toBeLessThan(landing);
    }
  });

  it('opens the reveal behind its PIN gate, not already revealed', () => {
    /*
     * `intent=reveal` maps to `reveal-pin`. Arriving already revealed would make a deep link a way
     * to skip the PIN or biometric that seeing a card number is supposed to cost.
     */
    expect(DETAIL).toMatch(/case 'reveal':[\s\S]{0,200}return 'reveal-pin'/);
  });
});
