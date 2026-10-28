import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/^\s*\/\/.*$/gm, '');

const TRANSFER = read('app/send-external.tsx');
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

describe('1. the canvas never shows a white system artifact', () => {
  it('the Android window and navigation bar are the graphite dark canvas, never black', () => {
    expect(appJson.backgroundColor).toBe('#1C1A1F');
    expect(appJson.android.backgroundColor).toBe('#1C1A1F');
    expect(appJson.androidNavigationBar.backgroundColor).toBe('#1C1A1F');
  });

  it('the navigation bar draws light buttons, for a dark canvas', () => {
    expect(appJson.androidNavigationBar.barStyle).toBe('light-content');
  });

  it('paints the NAVIGATOR container, which is what the white bar actually was', () => {
    const layout = read('app/_layout.tsx');
    const tabs = read('app/(tabs)/_layout.tsx');
    expect(layout).toMatch(/contentStyle:\s*\{\s*backgroundColor:\s*colors\.background\s*\}/);
    expect(tabs).toMatch(/sceneStyle:\s*\{\s*backgroundColor:\s*colors\.background\s*\}/);
    expect(strip(layout)).not.toMatch(/contentStyle:\s*\{\s*backgroundColor:\s*['"]#/);
  });

  it.each(SCREENS)('%s lifts its CTA clear of the system bars from real insets', (_name, src) => {
    expect(src).toMatch(/useSafeAreaInsets\(\)/);
    expect(src).toMatch(/insets\.bottom/);
    expect(strip(src)).not.toMatch(/paddingBottom:\s*(?:34|83|48)\b/);
  });

  it.each(SCREENS)('%s avoids the keyboard at the root', (_name, src) => {
    const usesKAV =
      /<KeyboardAvoidingView/.test(src) &&
      /behavior=\{Platform\.OS === 'ios' \? 'padding' : 'height'\}/.test(src);
    const usesAware = /<KeyboardAwareScrollViewCompat/.test(src);
    expect(usesKAV || usesAware, 'screen has no keyboard-avoidance root').toBe(true);
  });
});

describe('2. bank transfer is ordered so the amount is reachable', () => {
  const body = strip(TRANSFER);
  const at = (needle: string) => {
    const i = body.indexOf(needle);
    expect(i, `could not find ${needle}`).toBeGreaterThan(-1);
    return i;
  };

  it('shows who is being paid in a header that does not scroll away', () => {
    expect(TRANSFER).toMatch(/testID="transfer-beneficiary-header"/);
    expect(TRANSFER).toMatch(/step === 'form' && accountName \?/);
    expect(at('testID="transfer-beneficiary-header"')).toBeLessThan(at('<ScrollView'));
  });

  it('the header carries the avatar, the account and the bank', () => {
    const header = TRANSFER.slice(
      TRANSFER.indexOf('testID="transfer-beneficiary-header"'),
      TRANSFER.indexOf('<ScrollView'),
    );
    expect(header).toMatch(/recipientInitials\(accountName\)/);
    expect(header).toMatch(/maskAccountForDisplay\(accountNumber\)/);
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
    expect(useBalance).toBeGreaterThan(pills);
    expect(useBalance).toBeLessThan(narration);
  });

  it('offers a one-tap "use balance" pill alongside the presets', () => {
    const pillArea = TRANSFER.slice(
      TRANSFER.indexOf('styles.pillRow'),
      TRANSFER.indexOf('Narration (optional)'),
    );
    expect(pillArea).toMatch(/name="zap"/);
    expect(pillArea).toMatch(/Use balance/);
  });

  it('the CTA is pinned outside the scroll area and names the amount', () => {
    expect(at('</ScrollView>')).toBeLessThan(at('styles.ctaBar'));
    expect(TRANSFER).toMatch(/Send \$\{formatNaira\(parseFloat\(amount\)\)\}/);
  });

  it('keeps list-row vertical padding in the 12–16 range', () => {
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

describe('3. buy data is a dropdown + sheet, priced, with a CTA that is always reachable', () => {
  const SHEET = read('components/DataBundleSheet.tsx');

  it('opens the bundle list from a dropdown rather than rendering every tile inline', () => {
    expect(DATA).toMatch(/testID="data-bundle-dropdown"/);
    expect(DATA).toMatch(/<DataBundleSheet/);
    expect(DATA).toMatch(/setSheetOpen\(true\)/);
    expect(strip(DATA)).not.toMatch(/styles\.planGrid/);
  });

  it('shows a saving pill on eligible bundles, from the server-priced discount', () => {
    expect(SHEET).toMatch(/p\.payable/);
    expect(SHEET).toMatch(/p\.discount\b/);
    expect(SHEET).toMatch(/p\.discountPercent/);
    expect(SHEET).toMatch(/styles\.rowBadge/);
    expect(SHEET).toMatch(/textDecorationLine:\s*'line-through'/);
  });

  it('keeps the pay button mounted even before a bundle is chosen', () => {
    const body = strip(DATA);
    const barAt = body.indexOf('styles.ctaBar');
    expect(barAt).toBeGreaterThan(-1);
    const before = body.slice(Math.max(0, barAt - 200), barAt);
    expect(before).not.toMatch(/\{chosenPlan \? \(/);
    expect(DATA).toMatch(/'Select data bundle'/);
    expect(DATA).toMatch(/'Enter phone number'/);
  });

  it('the pill reads "Save …", matching the wording used in the sheet', () => {
    expect(DISCOUNT).toMatch(/return `Save \$\{quote\.percent\}%`/);
    expect(DISCOUNT).toMatch(/return `Save ₦\$\{quote\.discount\.toLocaleString\('en-NG'\)\}`/);
    expect(DISCOUNT).not.toMatch(/% off`/);
    expect(DISCOUNT).not.toMatch(/ off`/);
  });

  it('reveals a bottom pay button only once a plan is chosen, naming the price', () => {
    expect(DATA).toMatch(/\{chosenPlan \? \(/);
    expect(DATA).toMatch(/Pay ₦\$\{\(chosenPlan\.payable \?\? chosenPlan\.price\)\.toLocaleString\(\)\}`/);
    expect(strip(DATA)).not.toMatch(/Pay ₦[^`]*\$\{chosenPlan\.size\}/);
    expect(DATA).toMatch(/\{chosenPlan\.size\} · \{chosenPlan\.validity\}/);
    const body = strip(DATA);
    expect(body.indexOf('</ScrollView>')).toBeLessThan(body.indexOf('styles.ctaBar'));
  });
});

describe('4. the meter and smartcard holder are verified before the money moves', () => {
  it('no input uses a "#" hashtag as a placeholder', () => {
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
    expect(VERIFY).toMatch(/const MIN_DIGITS = 10/);
    expect(VERIFY).toMatch(/const DEBOUNCE_MS = \d+/);
    expect(VERIFY).toMatch(/digits\.length < MIN_DIGITS/);
    expect(VERIFY).toMatch(/api\.post[\s\S]{0,200}?'\/api\/bills\/verify-customer'/);
    expect(VERIFY).toMatch(/customerId: digits/);
    expect(VERIFY).toMatch(/token\.current !== current/);
  });

  it('renders a high-contrast verified card with the customer name', () => {
    expect(VERIFY).toMatch(/testID="verify-found"/);
    expect(VERIFY).toMatch(/backgroundColor: colors\.success/);
    expect(VERIFY).toMatch(/\{state\.name\}/);
  });

  it('the verified name is carried into the confirmation sheet', () => {
    for (const src of [ELEC, CABLE]) {
      expect(src).toMatch(/label: 'Account name', value: verifiedName/);
    }
  });

  it('Pay is blocked while checking and on a confirmed mismatch — but not on an outage', () => {
    for (const [name, src] of [['electricity', ELEC], ['cable', CABLE]] as const) {
      expect(src, name).toMatch(
        /verificationBlocks =\s*verifyState === 'checking' \|\| verifyState === 'not_found'/,
      );
      expect(src, name).toMatch(/disabled=\{verificationBlocks\}/);
    }
  });

  it('provider selectors are elevated cards with a clear active border', () => {
    const elevated = (block: string) =>
      /elevation:\s*1/.test(block) && /shadowOpacity:\s*0\.05/.test(block);

    const disco = ELEC.slice(ELEC.indexOf('discoBtn: {'), ELEC.indexOf('discoText:'));
    const provider = CABLE.slice(CABLE.indexOf('providerBtn: {'), CABLE.indexOf('providerText:'));
    expect(elevated(disco), 'discoBtn is not elevated').toBe(true);
    expect(elevated(provider), 'providerBtn is not elevated').toBe(true);

    expect(ELEC).toMatch(/borderWidth: active \? 2 : 1\.5/);
    expect(CABLE).toMatch(/borderWidth: active \? 2 : 1\.5/);
  });
});

describe('5. every payment is authorised in one sheet', () => {
  it.each(SCREENS)('%s opens the checkout sheet rather than its own dialog', (_name, src) => {
    expect(src).toMatch(/<CheckoutSheet/);
    expect(src).toMatch(/onAuthorize=/);
  });

  it('the sheet shows a summary first, then swaps to PIN in place', () => {
    expect(SHEET).toMatch(/mode/);
    expect(SHEET).toMatch(/setMode\('pin'\)/);
    expect(SHEET).toMatch(/rows/);
    expect(SHEET).toMatch(/sourceBalance/);
  });

  it('the PIN sheet uses a drawn keypad, so the OS keyboard can never cover the dots', () => {
    expect(SHEET).not.toMatch(/TextInput/);
    expect(SHEET).not.toMatch(/KeyboardAvoidingView/);
    expect(SHEET).toMatch(/<PinKeypad/);
    expect(KEYPAD).toMatch(/\['1', '2', '3'\]/);
    expect(KEYPAD).toMatch(/PIN_LENGTH/);
  });

  it('offers biometrics inside the PIN step, with the PIN always available', () => {
    expect(SHEET).toMatch(/useTxnBiometricStepUp/);
    expect(SHEET).toMatch(/biometricScope/);
  });

  it('submits on the fourth digit rather than needing a confirm tap', () => {
    expect(KEYPAD).toMatch(/next\.length === PIN_LENGTH/);
    expect(SHEET).toMatch(/onComplete=\{onComplete\}/);
  });
});
