import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MOBILE = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(MOBILE, p), 'utf8');
const code = (p: string) =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const BILLS_WITH_VERIFY = ['app/cable.tsx', 'app/electricity.tsx'] as const;

describe('the name lookup can gate the Pay button', () => {
  it('the verify bar reports its state, not just a name', () => {
    const bar = code('components/CustomerVerifyBar.tsx');
    expect(bar).toMatch(/onStateChange\?: \(state: VerifyState\['kind'\]\) => void/);
  });

  it('every state transition is reported, via one setter', () => {
    const bar = code('components/CustomerVerifyBar.tsx');
    expect(bar).toMatch(/const applyState = \(next: VerifyState\) => \{/);
    expect(bar).toMatch(/onStateChange\?\.\(next\.kind\)/);
    expect(bar, 'a raw setState bypasses the reporting').not.toMatch(/setState\(\{ kind:/);
  });

  it.each(BILLS_WITH_VERIFY)('%s blocks Pay while checking and when not found', (file) => {
    const src = code(file);
    expect(src).toMatch(/onStateChange=\{setVerifyState\}/);
    expect(src).toMatch(
      /verificationBlocks = verifyState === 'checking' \|\| verifyState === 'not_found'/,
    );
    expect(src).toMatch(/disabled=\{verificationBlocks\}/);
  });

  it.each(BILLS_WITH_VERIFY)('%s does NOT block Pay when verification is merely unavailable', (file) => {
    const src = code(file);
    expect(src).not.toMatch(/verifyState !== 'found'/);
    expect(src).not.toMatch(/verificationBlocks[^\n]*'unavailable'/);
    expect(src).not.toMatch(/verificationBlocks[^\n]*'unsupported'/);
  });

  it.each(BILLS_WITH_VERIFY)('%s tells the customer WHY Pay is disabled', (file) => {
    expect(code(file)).toMatch(/verificationBlocks \?/);
    expect(code(file)).toMatch(/styles\.gateNote/);
  });
});

describe('the Pay CTA clears the system bars and floating overlays', () => {
  it.each(BILLS_WITH_VERIFY)('%s pins the CTA outside the scroll list', (file) => {
    const src = code(file);
    expect(src).toMatch(/styles\.ctaBar/);
    expect(src.indexOf('styles.ctaBar')).toBeGreaterThan(src.indexOf('</ScrollView>'));
  });

  it.each(BILLS_WITH_VERIFY)('%s offsets by the real inset with extra overlay clearance', (file) => {
    expect(code(file)).toMatch(/Math\.max\(insets\.bottom, 12\) \+ 28/);
  });

  it.each(BILLS_WITH_VERIFY)('%s constrains the scroll list instead of padding it', (file) => {
    const src = code(file);
    expect(src).toMatch(
      /<(?:ScrollView|KeyboardAwareScrollViewCompat)\s+style=\{styles\.flex\}/,
    );
    expect(src).toMatch(/flex: \{ flex: 1 \}/);
    expect(src).toMatch(/Math\.max\(insets\.bottom, 12\) \+ 28/);
  });
});

describe('an in-sheet PIN never uses the system keyboard', () => {
  it('PinSheet uses the drawn keypad, not PinPad', () => {
    const sheet = code('components/PinSheet.tsx');
    expect(sheet).toMatch(/PinKeypad/);
    expect(sheet, 'PinPad raises the OS keyboard over the sheet').not.toMatch(/<PinPad/);
  });

  it('the shared keypad exists and is self-contained', () => {
    const pad = code('components/PinKeypad.tsx');
    expect(pad).not.toMatch(/TextInput/);
    expect(pad).toMatch(/export function PinKeypad/);
    expect(pad).toMatch(/styles\.boxes/);
    expect(pad).toMatch(/styles\.boxDot/);
  });

  it('the keypad fires only on the last digit, after the dot is drawn', () => {
    const pad = code('components/PinKeypad.tsx');
    expect(pad).toMatch(/next\.length === PIN_LENGTH/);
    expect(pad).toMatch(/setTimeout\(\(\) => onComplete\(next\), 110\)/);
  });

  it('the keypad goes inert while a PIN is being checked, without resizing the sheet', () => {
    const pad = code('components/PinKeypad.tsx');
    expect(pad).toMatch(/keypadDisabled/);
    expect(pad).toMatch(/opacity: 0\.45/);
    expect(pad).toMatch(/if \(disabled\) return;/);
  });

  it('PinSheet clears the digits when a PIN is rejected, and on open', () => {
    const sheet = code('components/PinSheet.tsx');
    expect(sheet, 'PinSheet must not re-implement the clearing rule').not.toMatch(
      /if \(error\) setPin\(''\)/,
    );
    expect(sheet).toMatch(/usePinDigits\(\{ busy: loading, error \}\)/);
    expect(sheet).toMatch(/if \(visible\) reset\(\)/);
  });
});

describe('cable packages read as a choice', () => {
  const cable = code('app/cable.tsx');

  it('marks the selected package strongly enough to see in light mode', () => {
    expect(cable).toMatch(/borderWidth: active \? 2 : 1/);
    expect(cable).toMatch(/\$\{colors\.primary\}1A/);
  });

  it('shows one price per package: the total that will leave the wallet', () => {
    expect(cable).toMatch(/canQuoteTotal\(utilityFee\.fee\) \? charge\.total : p\.amount/);
    // `?? 0` tolerated: the list now also renders packages that cannot be bought, whose amount is
    // null, and those show a reason instead of a price. The property being pinned is unchanged —
    // the charge is computed from the package's own amount, and the price displayed is the total.
    expect(cable).toMatch(/utilityCharge\(p\.amount(?: \?\? 0)?, utilityFee\.fee\)/);
  });

  it('shows no discount badge, because cable has no discount', () => {
    expect(cable).not.toMatch(/styles\.packageBadge/);
    expect(cable).not.toMatch(/discountBadge\(/);
    expect(cable).not.toMatch(/quoteDiscount\(/);
  });

  it('reads the fee that is actually applied, not the rules that are not', () => {
    expect(cable).toMatch(/useUtilityFee\('cable', provider\)/);
    expect(cable).not.toMatch(/useDiscountRules\(\)/);
  });
});
