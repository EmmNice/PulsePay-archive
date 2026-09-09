/**
 * The Tier-1 specification for the four core payment flows, pinned.
 *
 * ## Why this file exists at all
 *
 * The owner gave a five-part specification for bank transfer, buy data, electricity and cable,
 * and then had to ask whether it had been done — because there was no way to tell. Claims about
 * this code had already proved wrong twice. Auditing four screens by hand to answer "is the
 * discount pill there" is not something anybody should have to do a second time.
 *
 * So each point is a test. A future claim that the spec is met is either true or this file fails.
 *
 * ## What these tests are and are not
 *
 * Source assertions. There is no emulator in this sandbox — no `/dev/kvm`, no hardware
 * virtualisation — so a screen cannot be rendered and inspected here. These prove the elements
 * exist, in the stated order, wired to the stated helpers. They do NOT prove the result looks
 * right on a handset, and nothing in this file should be quoted as evidence that it does.
 *
 * ## Two deliberate deviations from the letter of the spec
 *
 * Both are recorded here rather than silently "fixed", because in both cases the specified thing
 * would be worse and the reasoning belongs next to the assertion:
 *
 * 1. **The spec asks for the bottom CTA in a `SafeAreaView edges={['bottom']}`.** The screens use
 *    `useSafeAreaInsets()` and add `insets.bottom` to the bar's padding instead. That is the same
 *    outcome by the mechanism this repo's own mobile steering mandates — it forbids magic inset
 *    numbers and names `useSafeAreaInsets` as the correct source — and it avoids a second
 *    inset-consuming view nested inside one that already consumed it, which double-pads.
 * 2. **The spec asks for Pay to stay locked until the customer name verifies.** It is gated on
 *    `checking` and `not_found` only, NOT on success. A 9PSB name-enquiry outage would otherwise
 *    make every electricity and cable bill unpayable platform-wide — an availability failure far
 *    worse than the typo it would prevent. This is long-standing, documented on both screens, and
 *    separately pinned by `billScreenGating.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/^\s*\/\/.*$/gm, '');

const TRANSFER = read('app/send-external.tsx');
/** The one keypad every prompt renders. Its grid, its length test and its haptics live here. */
const KEYPAD = read('components/PinKeypad.tsx');
const DATA = read('app/data-plans.tsx');
const ELEC = read('app/electricity.tsx');
const CABLE = read('app/cable.tsx');
const SHEET = read('components/CheckoutSheet.tsx');
const VERIFY = read('components/CustomerVerifyBar.tsx');
const DISCOUNT = read('lib/discountLogic.ts');

const SCREENS = [
  ['send-external', TRANSFER],
  ['data-plans', DATA],
  ['electricity', ELEC],
  ['cable', CABLE],
] as const;

const appJson = JSON.parse(read('app.json')).expo;

// ─────────────────────────────────────────────────────────────────────────────
// 1. GLOBAL SAFE AREA & CANVASES
// ─────────────────────────────────────────────────────────────────────────────

describe('1. the canvas never shows a white system artifact', () => {
  it('the Android window and navigation bar are pure black, not a near-black', () => {
    /*
     * `#0F1115` was here, which is the surface colour and NOT the same as the window
     * background. The gap showed as a faint band against a true-black nav bar on OLED
     * devices. Pure `#000000` is what the dark ramp's background token resolves to, so the
     * native theme and the JS theme agree on the first frame and every frame after.
     */
    expect(appJson.backgroundColor).toBe('#000000');
    expect(appJson.android.backgroundColor).toBe('#000000');
    expect(appJson.androidNavigationBar.backgroundColor).toBe('#000000');
  });

  it('the navigation bar draws light buttons, for a dark canvas', () => {
    expect(appJson.androidNavigationBar.barStyle).toBe('light-content');
  });

  it('paints the NAVIGATOR container, which is what the white bar actually was', () => {
    /*
     * ── The white strip along the bottom of every screen. ──────────────────────
     *
     * React Navigation paints the container behind each screen from its OWN theme, and this
     * app never gives it one — the `ThemeProvider` in `_layout.tsx` is PulsePay's
     * (`@/context/ThemeContext`), not react-navigation's — so the navigator fell through to
     * its built-in DEFAULT light theme (a near-white `rgb(242,242,242)`). Under
     * `edgeToEdgeEnabled` that showed as a light strip between the content and the Android
     * navigation bar, on every screen.
     *
     * Why this test exists rather than trusting the earlier fix: v22 shipped
     * `expo-navigation-bar` calls for this symptom, and every setter in that module is
     * documented "supported only when edge-to-edge is disabled" — which this app has ON. So
     * those calls are no-ops and the strip survived a whole native build. The real fix is to
     * paint the navigator's own container, and it must not regress into the nav-bar approach
     * again.
     */
    const layout = read('app/_layout.tsx');
    const tabs = read('app/(tabs)/_layout.tsx');
    // Root stack: every modal/card screen sits on the app's own background.
    expect(layout).toMatch(/contentStyle:\s*\{\s*backgroundColor:\s*colors\.background\s*\}/);
    // Tab scenes: the same container, a different navigator.
    expect(tabs).toMatch(/sceneStyle:\s*\{\s*backgroundColor:\s*colors\.background\s*\}/);
    // Taken from the live theme, not a hardcoded black — light mode is #FFF6F5, not white.
    expect(strip(layout)).not.toMatch(/contentStyle:\s*\{\s*backgroundColor:\s*['"]#/);
  });

  it.each(SCREENS)('%s lifts its CTA clear of the system bars from real insets', (_name, src) => {
    /*
     * Deviation 1 in the header. `insets.bottom` from `useSafeAreaInsets`, not a nested
     * SafeAreaView and never a hardcoded 34/83 — a magic number is an iPhone measurement
     * leaking into Android, which this repo's steering forbids by name.
     */
    expect(src).toMatch(/useSafeAreaInsets\(\)/);
    expect(src).toMatch(/insets\.bottom/);
    // No hardcoded home-indicator or nav-bar heights.
    expect(strip(src)).not.toMatch(/paddingBottom:\s*(?:34|83|48)\b/);
  });

  it.each(SCREENS)('%s avoids the keyboard at the root', (_name, src) => {
    /*
     * Two valid mechanisms in this app, and each screen must use one of them:
     *
     *   • `KeyboardAvoidingView` (behavior padding on iOS, height on Android) — the classic
     *     shell, used by the screens whose input sits at the top (bank transfer, buy data).
     *   • `KeyboardAwareScrollViewCompat` (react-native-keyboard-controller) — additionally
     *     scrolls the FOCUSED field above the keyboard, used by electricity and cable where a
     *     mid-form meter / smartcard input and its "Verified Name" card would otherwise be
     *     hidden behind the keypad.
     */
    const usesKAV =
      /<KeyboardAvoidingView/.test(src) &&
      /behavior=\{Platform\.OS === 'ios' \? 'padding' : 'height'\}/.test(src);
    const usesAware = /<KeyboardAwareScrollViewCompat/.test(src);
    expect(usesKAV || usesAware, 'screen has no keyboard-avoidance root').toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. BANK TRANSFER
// ─────────────────────────────────────────────────────────────────────────────

describe('2. bank transfer is ordered so the amount is reachable', () => {
  const body = strip(TRANSFER);
  const at = (needle: string) => {
    const i = body.indexOf(needle);
    expect(i, `could not find ${needle}`).toBeGreaterThan(-1);
    return i;
  };

  it('shows who is being paid in a header that does not scroll away', () => {
    /*
     * The gap this closed. There was a confirmation card inside the account bar and nothing
     * else — so by the time the customer had scrolled to the amount field and the presets, the
     * only thing naming the recipient had left the screen. The last step before a debit should
     * never make "who am I paying" something you scroll back up to check.
     *
     * It renders only once a name is confirmed: a header that appears empty and then fills in
     * would shift the whole form down while somebody is typing into it.
     */
    expect(TRANSFER).toMatch(/testID="transfer-beneficiary-header"/);
    expect(TRANSFER).toMatch(/step === 'form' && accountName \?/);
    // Outside the ScrollView, which is what "does not scroll away" means.
    expect(at('testID="transfer-beneficiary-header"')).toBeLessThan(at('<ScrollView'));
  });

  it('the header carries the avatar, the account and the bank', () => {
    const header = TRANSFER.slice(
      TRANSFER.indexOf('testID="transfer-beneficiary-header"'),
      TRANSFER.indexOf('<ScrollView'),
    );
    expect(header).toMatch(/recipientInitials\(accountName\)/);
    expect(header).toMatch(/maskAccountForDisplay\(accountNumber\)/);
    // The bank as its shared tile, so it looks identical here and on the recents strip.
    expect(header).toMatch(/bankBadge\(\{ code: bankCode, name: bankName \}/);
  });

  it('runs account input → amount → pills → narration → sticky CTA, in that order', () => {
    const accountInput = at('testID="transfer-account-input"');
    const amount = at('styles.amountRow');
    const pills = at('styles.pillRow');
    const useBalance = at('testID="transfer-use-balance"');
    const narration = at('Narration (optional)');
    const cta = at('styles.ctaBar');

    expect(accountInput).toBeLessThan(amount);
    expect(amount).toBeLessThan(pills);
    expect(pills).toBeLessThan(narration);
    expect(narration).toBeLessThan(cta);
    // The "use balance" pill belongs to the pill row, not somewhere else.
    expect(useBalance).toBeGreaterThan(pills);
    expect(useBalance).toBeLessThan(narration);
  });

  it('offers a one-tap "use balance" pill alongside the presets', () => {
    /*
     * Sliced from the RAW source, not from `body`. `at()` indexes the comment-stripped copy, and
     * an earlier version of this test used those offsets against the raw string — which silently
     * cut the wrong window and failed on correct code. Stripped offsets are only valid against
     * the stripped text.
     */
    const pillArea = TRANSFER.slice(
      TRANSFER.indexOf('styles.pillRow'),
      TRANSFER.indexOf('Narration (optional)'),
    );
    expect(pillArea).toMatch(/name="zap"/); // the ⚡, as an icon rather than an emoji
    expect(pillArea).toMatch(/Use balance/);
  });

  it('the CTA is pinned outside the scroll area and names the amount', () => {
    expect(at('</ScrollView>')).toBeLessThan(at('styles.ctaBar'));
    expect(TRANSFER).toMatch(/Send \$\{formatNaira\(parseFloat\(amount\)\)\}/);
  });

  it('keeps list-row vertical padding in the 12–16 range', () => {
    /*
     * The reason the range matters: the gaps were 20/16/14 at three nesting levels and they
     * compound, so the form ran past the fold on a 6.1" screen with nothing but whitespace to
     * show for it. Every row-level padding is checked, so adding a new row cannot quietly
     * reintroduce the drift.
     */
    for (const style of ['beneItem', 'bankItem', 'resolvedCard', 'skeletonCard', 'beneHeader']) {
      const decl = TRANSFER.slice(TRANSFER.indexOf(`${style}: {`));
      const block = decl.slice(0, decl.indexOf('}'));
      const pad = block.match(/padding(?:Vertical)?:\s*(\d+(?:\.\d+)?)/);
      expect(pad, `${style} declares no padding`).toBeTruthy();
      const value = Number(pad![1]);
      expect(value, `${style} padding is ${value}, outside 12–16`).toBeGreaterThanOrEqual(12);
      expect(value, `${style} padding is ${value}, outside 12–16`).toBeLessThanOrEqual(16);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. BUY DATA
// ─────────────────────────────────────────────────────────────────────────────

describe('3. buy data is a dropdown + sheet, priced, with a CTA that is always reachable', () => {
  /*
   * ── REWRITTEN: the grid became a dropdown. ─────────────────────────────────
   *
   * The two-column grid these assertions used to pin was itself the bug the owner reported as
   * "look at data, nowhere to pay": MTN's monthly bucket is ~30 tiles, so the list ran for
   * screenfuls and pushed the pay button below the fold. The bundle list now lives in
   * `components/DataBundleSheet.tsx` behind a dropdown, so the form is a fixed height and the
   * CTA cannot be pushed anywhere. The PROPERTIES are unchanged — server-priced saving, "Save …"
   * wording, a reachable commit control — so they are re-pinned at their new home rather than
   * deleted.
   */
  const SHEET = read('components/DataBundleSheet.tsx');

  it('opens the bundle list from a dropdown rather than rendering every tile inline', () => {
    expect(DATA).toMatch(/testID="data-bundle-dropdown"/);
    expect(DATA).toMatch(/<DataBundleSheet/);
    expect(DATA).toMatch(/setSheetOpen\(true\)/);
    // The old inline grid must be gone, or the fold problem comes back with it.
    expect(strip(DATA)).not.toMatch(/styles\.planGrid/);
  });

  it('shows a saving pill on eligible bundles, from the server-priced discount', () => {
    /*
     * The saving comes from the SERVER: GET /api/data/plans decorates each plan with
     * `payable` / `discount` / `discountPercent` using the same `quoteDataPurchase` the debit
     * uses. So the pill reflects `data_commission_percent` (the admin percentage that was
     * previously invisible in the app) as well as any flat per-plan rule, and can never promise
     * a discount the charge does not give — the display and the debit are the same arithmetic.
     */
    expect(SHEET).toMatch(/p\.payable/);
    expect(SHEET).toMatch(/p\.discount\b/);
    expect(SHEET).toMatch(/p\.discountPercent/);
    expect(SHEET).toMatch(/styles\.rowBadge/);
    // And the struck-through face value beside it, so the discount is legible as a discount.
    expect(SHEET).toMatch(/textDecorationLine:\s*'line-through'/);
  });

  it('keeps the pay button mounted even before a bundle is chosen', () => {
    /*
     * THE fix for "nowhere to pay". The bar used to be wrapped in `{chosenPlan ? (…) : null}`,
     * so the control a customer goes looking for did not exist until they had already done the
     * thing they were looking for it to do.
     */
    const body = strip(DATA);
    const barAt = body.indexOf('styles.ctaBar');
    expect(barAt).toBeGreaterThan(-1);
    // No conditional mount immediately before the bar.
    const before = body.slice(Math.max(0, barAt - 200), barAt);
    expect(before).not.toMatch(/\{chosenPlan \? \(/);
    // It says why it is inert instead of being a dead button.
    expect(DATA).toMatch(/'Select data bundle'/);
    expect(DATA).toMatch(/'Enter phone number'/);
  });

  it('the pill reads "Save …", matching the wording used in the sheet', () => {
    /*
     * It said "₦20 off" / "2% off". The sheet says "You save ₦20". Two words for one number, on
     * two screens a customer sees in sequence.
     */
    expect(DISCOUNT).toMatch(/return `Save \$\{quote\.percent\}%`/);
    expect(DISCOUNT).toMatch(/return `Save ₦\$\{quote\.discount\.toLocaleString\('en-NG'\)\}`/);
    expect(DISCOUNT).not.toMatch(/% off`/);
    expect(DISCOUNT).not.toMatch(/ off`/);
  });

  it('reveals a bottom pay button only once a plan is chosen, naming the price', () => {
    expect(DATA).toMatch(/\{chosenPlan \? \(/);
    /*
     * The button names the DISCOUNTED price (payable), falling back to face value on an older
     * server that does not send `payable`.
     *
     * It used to name the bundle too — `Pay ₦50 · ${chosenPlan.size}` — and `size` is the
     * provider's own name for it, which for the social packs is a list of applications. The commit
     * control became a paragraph clipped at whatever width the handset was. The bundle moved to the
     * caption below, asserted next. See lib/__tests__/billCtaLabels.test.ts.
     */
    expect(DATA).toMatch(/Pay ₦\$\{\(chosenPlan\.payable \?\? chosenPlan\.price\)\.toLocaleString\(\)\}`/);
    /*
     * Against the stripped source. The comment in `data-plans.tsx` that explains this change
     * quotes the old label verbatim, so a negative assertion over the raw file matches the
     * explanation of the fix and reports the bug as still present.
     */
    expect(strip(DATA)).not.toMatch(/Pay ₦[^`]*\$\{chosenPlan\.size\}/);
    // Still named on the screen, immediately under the button that spends the money.
    expect(DATA).toMatch(/\{chosenPlan\.size\} · \{chosenPlan\.validity\}/);
    // Pinned outside the ScrollView, or it scrolls with the grid instead of staying reachable.
    const body = strip(DATA);
    expect(body.indexOf('</ScrollView>')).toBeLessThan(body.indexOf('styles.ctaBar'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. ELECTRICITY & CABLE
// ─────────────────────────────────────────────────────────────────────────────

describe('4. the meter and smartcard holder are verified before the money moves', () => {
  it('no input uses a "#" hashtag as a placeholder', () => {
    /*
     * A `#` prefix inside the field read as part of the value, so customers typed it and the
     * lookup failed on a number that was correct. Real specimen numbers show the expected
     * LENGTH, which is the actual question a customer has.
     */
    for (const [name, src] of SCREENS) {
      const placeholders = [...src.matchAll(/placeholder=(?:"([^"]*)"|\{`([^`]*)`\})/g)].map(
        (m) => m[1] ?? m[2],
      );
      for (const p of placeholders) {
        expect(p, `${name} has a '#' placeholder: ${p}`).not.toMatch(/#/);
      }
    }
  });

  it('both screens verify through the one shared bar, not two copies', () => {
    expect(ELEC).toMatch(/<CustomerVerifyBar/);
    expect(CABLE).toMatch(/<CustomerVerifyBar/);
    expect(ELEC).toMatch(/kind="electricity"/);
    expect(CABLE).toMatch(/kind="cable"/);
  });

  it('a full-length number triggers the lookup automatically, after a debounce', () => {
    /*
     * Automatic, so nobody has to find a "verify" button. Debounced, so typing ten digits is one
     * request rather than one per keystroke — and race-guarded, so a slow first response cannot
     * overwrite the name from a later, correct number.
     */
    expect(VERIFY).toMatch(/const MIN_DIGITS = 10/);
    expect(VERIFY).toMatch(/const DEBOUNCE_MS = \d+/);
    expect(VERIFY).toMatch(/digits\.length < MIN_DIGITS/);
    // `api.post<{…}>('/api/bills/verify-customer', …)` — the generic parameter sits between the
    // method and the call, so an assertion expecting `post(` immediately followed by the path
    // fails on correct code. It did.
    expect(VERIFY).toMatch(/api\.post[\s\S]{0,200}?'\/api\/bills\/verify-customer'/);
    expect(VERIFY).toMatch(/customerId: digits/);
    expect(VERIFY).toMatch(/token\.current !== current/);
  });

  it('renders a high-contrast verified card with the customer name', () => {
    expect(VERIFY).toMatch(/testID="verify-found"/);
    // Solid success fill, not a faint tint — this is the line the customer must actually read.
    expect(VERIFY).toMatch(/backgroundColor: colors\.success/);
    expect(VERIFY).toMatch(/\{state\.name\}/);
  });

  it('the verified name is carried into the confirmation sheet', () => {
    // Verifying and then not showing it at the moment of authorising would waste the check.
    for (const src of [ELEC, CABLE]) {
      expect(src).toMatch(/label: 'Account name', value: verifiedName/);
    }
  });

  it('Pay is blocked while checking and on a confirmed mismatch — but not on an outage', () => {
    /*
     * Deviation 2 in the header. Blocking on anything other than `checking` and `not_found`
     * would mean a 9PSB name-enquiry outage makes every electricity and cable bill on the
     * platform unpayable. That is a worse failure than the typo it would catch.
     */
    for (const [name, src] of [['electricity', ELEC], ['cable', CABLE]] as const) {
      expect(src, name).toMatch(
        /verificationBlocks =\s*verifyState === 'checking' \|\| verifyState === 'not_found'/,
      );
      expect(src, name).toMatch(/disabled=\{verificationBlocks\}/);
    }
  });

  it('provider selectors are elevated cards with a clear active border', () => {
    /*
     * They were flat bordered boxes while the package list beside them was raised, so the
     * providers read as a static legend rather than the first choice to make. Same shadow
     * values as `packageRow` so the two pickers in this flow are the same kind of object.
     */
    const elevated = (block: string) =>
      /elevation:\s*1/.test(block) && /shadowOpacity:\s*0\.05/.test(block);

    const disco = ELEC.slice(ELEC.indexOf('discoBtn: {'), ELEC.indexOf('discoText:'));
    const provider = CABLE.slice(CABLE.indexOf('providerBtn: {'), CABLE.indexOf('providerText:'));
    expect(elevated(disco), 'discoBtn is not elevated').toBe(true);
    expect(elevated(provider), 'providerBtn is not elevated').toBe(true);

    // And the active state is a real border change, not only a shadow — a shadow alone does not
    // survive being looked at on a dark surface.
    expect(ELEC).toMatch(/borderWidth: active \? 2 : 1\.5/);
    expect(CABLE).toMatch(/borderWidth: active \? 2 : 1\.5/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. PAYMENT AUTHORIZATION
// ─────────────────────────────────────────────────────────────────────────────

describe('5. every payment is authorised in one sheet', () => {
  it.each(SCREENS)('%s opens the checkout sheet rather than its own dialog', (_name, src) => {
    // One sheet for all four, so the summary, the PIN rules and the biometric scope cannot
    // drift between the screen a customer used and the one they used yesterday.
    expect(src).toMatch(/<CheckoutSheet/);
    expect(src).toMatch(/onAuthorize=/);
  });

  it('the sheet shows a summary first, then swaps to PIN in place', () => {
    expect(SHEET).toMatch(/mode/);
    expect(SHEET).toMatch(/setMode\('pin'\)/);
    // The summary names what is being bought and what it costs before any PIN is asked for.
    expect(SHEET).toMatch(/rows/);
    expect(SHEET).toMatch(/sourceBalance/);
  });

  it('the PIN sheet uses a drawn keypad, so the OS keyboard can never cover the dots', () => {
    /*
     * The specified fix was "KeyboardAvoidingView OR a custom in-sheet keypad". The keypad is
     * the stronger of the two and is what is here: with no `TextInput` there is no OS keyboard
     * to avoid, so the title and the four dots cannot be covered on any device, whatever that
     * device's keyboard does. `KeyboardAvoidingView` only mitigates it.
     */
    expect(SHEET).not.toMatch(/TextInput/);
    expect(SHEET).not.toMatch(/KeyboardAvoidingView/);
    /*
     * The grid itself now lives in `PinKeypad`, which this sheet renders. It used to be a private copy
     * here — and the copy was the substance of seven "the PIN looks different" reports, so its absence
     * is the fix rather than a regression. The property is unchanged and is asserted where the keys are.
     */
    expect(SHEET).toMatch(/<PinKeypad/);
    expect(KEYPAD).toMatch(/\['1', '2', '3'\]/);
    expect(KEYPAD).toMatch(/PIN_LENGTH/);
  });

  it('offers biometrics inside the PIN step, with the PIN always available', () => {
    expect(SHEET).toMatch(/useTxnBiometricStepUp/);
    expect(SHEET).toMatch(/biometricScope/);
  });

  it('submits on the fourth digit rather than needing a confirm tap', () => {
    // Moved with the keypad. `CheckoutSheet` hands it `onComplete`; the keypad decides when.
    expect(KEYPAD).toMatch(/next\.length === PIN_LENGTH/);
    expect(SHEET).toMatch(/onComplete=\{onComplete\}/);
  });
});
