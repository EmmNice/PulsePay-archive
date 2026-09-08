/**
 * Every transaction PIN prompt looks the same, wherever it is asked.
 *
 * ## The report
 *
 * > "the pin you put for before you view card, is that static own? I don't like that, use the
 * > normal one transaction has"
 *
 * And earlier, about the card funding and withdrawal screens:
 *
 * > "this pin side doesn't look standard like how transfer and bill payment pin flow is"
 *
 * Both are the same defect. PulsePay had **two** PIN keypads:
 *
 *   • `CheckoutSheet`'s private one — the bank transfer, the PulsePay-to-PulsePay transfer and
 *     all four bill flows. Four 54×60 rounded boxes, each with a dot when filled.
 *   • `PinKeypad` — the six `PinStepUp` money flows plus the card-section gate. Four hollow
 *     14px circles.
 *
 * Behaviourally they were identical: the same key rows, the same pressed transform, the same
 * delete glyph. The one thing that differed was the only part a customer sees.
 *
 * ## How it survived a change that was supposed to fix it
 *
 * `PinStepUp` was deliberately moved onto `PinKeypad` to make it match Bank Transfer, and its
 * docblock still argues the case at length — on the premise that Bank Transfer "goes through
 * `CheckoutSheet` and therefore `PinKeypad`". It does not. `CheckoutSheet` carries its own copy.
 * The premise was wrong, so the change delivered the reasoning without the outcome, and the
 * screens still did not match.
 *
 * That is why this file compares the two implementations directly instead of asserting that one
 * of them contains a particular value: a test that only checked `PinKeypad` would have passed
 * throughout.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (relative: string) => readFileSync(join(__dirname, '..', '..', relative), 'utf8');

const PAD = read('components/PinKeypad.tsx');
const SHEET = read('components/CheckoutSheet.tsx');

/** Pull a numeric style property out of a StyleSheet block, e.g. `box: { width: 54 ... }`. */
function styleNumber(source: string, block: string, prop: string): number | null {
  const at = source.indexOf(`${block}: {`);
  if (at === -1) return null;
  const body = source.slice(at, source.indexOf('}', at));
  const m = body.match(new RegExp(`${prop}:\\s*([\\d.]+)`));
  return m ? Number(m[1]) : null;
}

describe('the two PIN indicators are the same object', () => {
  /*
   * Compared property by property rather than by eye. Every one of these was a visible
   * difference between the card prompt and the transfer prompt before this.
   */
  for (const prop of ['width', 'height', 'borderRadius', 'borderWidth']) {
    it(`the filled-digit box agrees on ${prop}`, () => {
      const pad = styleNumber(PAD, 'box', prop);
      const sheet = styleNumber(SHEET, 'box', prop);
      expect(pad, `PinKeypad has no box.${prop}`).not.toBeNull();
      expect(sheet, `CheckoutSheet has no box.${prop}`).not.toBeNull();
      expect(pad, `box.${prop} differs between the two prompts`).toBe(sheet);
    });
  }

  it('the inner dot agrees', () => {
    for (const prop of ['width', 'height', 'borderRadius']) {
      expect(styleNumber(PAD, 'boxDot', prop), `boxDot.${prop}`).toBe(
        styleNumber(SHEET, 'boxDot', prop),
      );
    }
  });

  it('the row spacing agrees', () => {
    expect(styleNumber(PAD, 'boxes', 'gap')).toBe(styleNumber(SHEET, 'boxes', 'gap'));
  });

  it('neither draws the old hollow circle any more', () => {
    /*
     * The specific thing that read as "static": a 14px ring with nothing inside it. Asserted as
     * absent in both files so it cannot come back to one of them.
     */
    for (const [name, src] of [
      ['PinKeypad', PAD],
      ['CheckoutSheet', SHEET],
    ] as const) {
      expect(src, `${name} still has a circle indicator`).not.toMatch(/dot: \{ width: 14/);
      expect(src, `${name} still styles a dots row`).not.toMatch(/\bdots: \{/);
    }
  });

  it('a filled box is washed with the brand colour, not just outlined', () => {
    // The wash is most of why the filled state reads as filled at arm's length.
    for (const [name, src] of [
      ['PinKeypad', PAD],
      ['CheckoutSheet', SHEET],
    ] as const) {
      expect(src, `${name} does not tint a filled box`).toContain('`${colors.primary}14`');
    }
  });
});

describe('the keypads themselves still agree', () => {
  it('both lay out the same four rows with a blank and a delete', () => {
    for (const [name, src] of [
      ['PinKeypad', PAD],
      ['CheckoutSheet', SHEET],
    ] as const) {
      expect(src, `${name} row layout changed`).toMatch(/\['', '0', 'del'\]/);
      expect(src, `${name} lost the delete glyph`).toMatch(/name="delete"/);
    }
  });

  it('both press with the same scale', () => {
    for (const [name, src] of [
      ['PinKeypad', PAD],
      ['CheckoutSheet', SHEET],
    ] as const) {
      expect(src, `${name} pressed state differs`).toContain('transform: [{ scale: 0.97 }]');
    }
  });

  it('neither raises the system keyboard', () => {
    /*
     * The OS keyboard puts a clipboard button — on some Android keyboards, clipboard HISTORY —
     * next to a secret that authorises a debit. Both prompts draw their own keys.
     */
    expect(PAD).not.toMatch(/TextInput/);
    const pinStep = SHEET.slice(SHEET.indexOf('function PinStep('));
    expect(pinStep.slice(0, 4000)).not.toMatch(/TextInput/);
  });
});

describe('the card section gate uses the shared prompt, not one of its own', () => {
  it('renders PinStepUp rather than a bespoke keypad', () => {
    /*
     * This is what the report was actually looking at. The gate must not grow its own keypad —
     * a third PIN appearance would put us back where we started.
     */
    const gate = read('components/SectionPinGate.tsx');
    expect(gate).toContain('<PinStepUp');
    expect(gate).not.toMatch(/Pressable|keypad|Keypad/);
  });

  it('and PinStepUp uses the shared keypad', () => {
    const stepUp = read('components/PinStepUp.tsx');
    expect(stepUp).toContain('<PinKeypad');
  });
});
