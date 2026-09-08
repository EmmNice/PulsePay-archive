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
import { computeScreenLayout } from '../layout';

const read = (relative: string) => readFileSync(join(__dirname, '..', '..', relative), 'utf8');

const PAD = read('components/PinKeypad.tsx');
const SHEET = read('components/CheckoutSheet.tsx');

/** Source with comments removed, so prose about a rule is never mistaken for a breach of it. */
const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');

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
     *
     * Compared against CODE, not the file. The first version scanned raw source and failed on a
     * comment that explains which keypad the gate reuses — a rule that cannot be documented
     * without breaking it is a rule somebody deletes.
     */
    const gate = codeOnly(read('components/SectionPinGate.tsx'));
    expect(gate).toContain('<PinStepUp');
    expect(gate).not.toMatch(/Pressable|keypad|Keypad/);
  });

  it('and PinStepUp uses the shared keypad', () => {
    const stepUp = read('components/PinStepUp.tsx');
    expect(stepUp).toContain('<PinKeypad');
  });
});

/**
 * The third attempt at this report, and the first one aimed at the right thing.
 *
 * The two before it changed the indicator and then the keypad, both of which were already
 * identical by the time the complaint was repeated. What differed was WHERE the keypad sat: a
 * transfer asks in a bottom sheet with the keys under the thumb; the card gate asked top-aligned
 * in a full-screen scroll view, so the keypad finished mid-screen with a void beneath it.
 *
 * Same parts, different object on screen — the same mistake as the previous two, one level up. So
 * these assertions compare the CHROME the way the ones above compare the boxes.
 */
describe('the gate prompt sits in the same sheet chrome as a transfer', () => {
  const STEP_UP = read('components/PinStepUp.tsx');

  it('asks for the sheet presentation', () => {
    const gate = codeOnly(read('components/SectionPinGate.tsx'));
    expect(gate).toMatch(/presentation="sheet"/);
  });

  it('rounds its top corners by the same radius as CheckoutSheet', () => {
    for (const prop of ['borderTopLeftRadius', 'borderTopRightRadius']) {
      const panel = styleNumber(STEP_UP, 'sheetPanel', prop);
      const sheet = styleNumber(SHEET, 'sheet', prop);
      expect(panel, `PinStepUp sheetPanel has no ${prop}`).not.toBeNull();
      expect(panel, `${prop} differs from CheckoutSheet`).toBe(sheet);
    }
  });

  it('uses the same horizontal padding and top padding', () => {
    for (const prop of ['paddingHorizontal', 'paddingTop']) {
      expect(
        styleNumber(STEP_UP, 'sheetPanel', prop),
        `sheetPanel.${prop} differs from CheckoutSheet`,
      ).toBe(styleNumber(SHEET, 'sheet', prop));
    }
  });

  it('draws the same grabber', () => {
    for (const prop of ['width', 'height', 'borderRadius']) {
      expect(
        styleNumber(STEP_UP, 'grabber', prop),
        `grabber.${prop} differs from CheckoutSheet`,
      ).toBe(styleNumber(SHEET, 'grabber', prop));
    }
  });

  it('anchors the panel to the bottom rather than letting it sit where content ends', () => {
    /*
     * The actual defect. Without a growing spacer above it the panel renders at the top of the
     * available space, which is what put the keypad mid-screen.
     */
    expect(styleNumber(STEP_UP, 'sheetSpacer', 'flexGrow')).toBe(1);
  });

  it('is NOT a modal, so the tab bar stays reachable', () => {
    /*
     * `CheckoutSheet` is a modal because it interrupts a payment the customer started. This gate
     * is the first thing they meet on entering a tab, and a scrim over the tab bar would leave
     * somebody who cannot remember their PIN with no way out but the back gesture.
     */
    const code = codeOnly(STEP_UP);
    expect(code).not.toMatch(/<Modal/);
    expect(code).not.toMatch(/scrim/);
  });

  /**
   * ── THE FOURTH REPORT ────────────────────────────────────────────────────────
   *
   * #445 moved the prompt into a bottom sheet, which was the right diagnosis, and then anchored it
   * to the wrong floor. The panel carried `paddingBottom: 16` on the stated reasoning that "the tab
   * bar — not the window — is the floor". The tab bar is `position: 'absolute'`: it floats OVER this
   * panel. So the panel drew to the bottom of the window and the bar covered its last row, which is
   * `['', '0', 'del']`.
   *
   * The consequence was a lockout, not a cosmetic clip. A transaction PIN containing a 0 could not
   * be typed, and a mistyped digit could not be deleted, so the Cards tab was unopenable for anyone
   * in either case.
   *
   * Because this panel is NOT a modal, it cannot borrow `CheckoutSheet`'s `insets.bottom + 16` — the
   * one number that must differ between the two prompts, which is why it is asserted here rather
   * than compared for parity.
   */
  describe('the panel clears the floating tab bar', () => {
    it('reserves tabBarClearance, not a bare constant', () => {
      const code = codeOnly(STEP_UP);
      expect(
        code,
        'the sheet panel must reserve tabBarClearance — the tab bar is absolutely positioned and ' +
          'overlays it, so a fixed paddingBottom hides the 0 and delete keys',
      ).toMatch(/paddingBottom:\s*tabBarClearance/);
      expect(code, 'tabBarClearance must come from useScreenLayout').toMatch(
        /useScreenLayout\(\)/,
      );
    });

    it('does not copy CheckoutSheet\u2019s modal-only bottom padding', () => {
      const code = codeOnly(STEP_UP);
      /*
       * `insets.bottom + 16` is correct in a Modal, which covers the tab bar. Reintroducing it here
       * would restore the lockout, so its absence is the assertion.
       */
      expect(code).not.toMatch(/paddingBottom:\s*insets\.bottom/);
      expect(code).not.toMatch(/paddingBottom:\s*\d+\s*,/);
    });

    it('tabBarClearance genuinely exceeds the tab bar on both platforms', () => {
      /*
       * Guards the arithmetic this fix depends on rather than trusting the name. If `tabBarClearance`
       * ever stopped including the bottom inset, the padding above would compile, read correctly and
       * still hide the last row on a device with a home indicator.
       */
      for (const platform of ['ios', 'android'] as const) {
        const withIndicator = computeScreenLayout(platform, { top: 47, bottom: 34 });
        expect(withIndicator.tabBarClearance).toBeGreaterThan(withIndicator.tabBarHeight);
        expect(withIndicator.tabBarHeight).toBeGreaterThanOrEqual(34);
      }
    });

    it('the spacer yields before the panel does, so the keypad is never the thing squeezed', () => {
      /*
       * `flexShrink: 1` on the spacer. Without it the spacer keeps its content height and the panel
       * is what gets compressed on a short screen — the same class of failure as the padding bug,
       * arriving from the opposite direction.
       */
      expect(styleNumber(STEP_UP, 'sheetSpacer', 'flexShrink')).toBe(1);
    });
  });
});
