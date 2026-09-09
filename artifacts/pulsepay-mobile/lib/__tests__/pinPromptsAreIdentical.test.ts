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
import {
  computeScreenLayout,
  SHEET_BOTTOM_BREATHING_ROOM,
  TAB_CONTENT_BREATHING_ROOM,
} from '../layout';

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

  it('does not have to ask for the sheet, because there is nothing else', () => {
    /*
     * This asserted `presentation="sheet"` on the gate. The prop is gone.
     *
     * The sixth filing of this report — "use the one thats on transfer for all pin on the platform" —
     * was against the six PIN prompts in `app/card-detail.tsx`, which were all still the top-aligned
     * `inline` layout because that was the DEFAULT and each earlier fix had moved one caller instead
     * of the default. So `inline` was deleted rather than re-pointed: the sheet is not the default
     * now, it is the only layout.
     *
     * Asserted as the ABSENCE of the escape hatch. An enum with one legitimate value is a prop that
     * exists to be set wrongly, and re-adding it is the one change that could bring the old
     * appearance back to a single screen without anything else failing.
     */
    const stepUp = codeOnly(STEP_UP);
    expect(stepUp, 'the presentation prop is back — the old inline layout can return with it')
      .not.toMatch(/presentation\??:/);
    expect(stepUp, 'an inline branch is back in PinStepUp').not.toMatch(/'inline'/);
    expect(stepUp, 'PinStepUp draws its own ScrollView again').not.toMatch(/<ScrollView/);

    for (const caller of [
      'components/SectionPinGate.tsx',
      'app/cable.tsx',
      'app/electricity.tsx',
      'app/card-detail.tsx',
      'app/vault-detail.tsx',
    ] as const) {
      expect(codeOnly(read(caller)), `${caller} still passes a presentation`).not.toMatch(
        /presentation=/,
      );
    }
  });

  /**
   * The other half of that fix, and the half that is easy to forget.
   *
   * The sheet anchors its panel with `flexGrow` on the space above it, so it needs a parent with real
   * height. A `ScrollView`'s content container has none — it collapses to its children. So dropping
   * the `inline` layout would have achieved nothing on `card-detail` and `vault-detail`, whose PIN
   * steps render inside one: the panel would have sat directly under the summary, mid-screen, which
   * is visually the very layout being removed.
   *
   * Measured in the render harness (`HARNESS_SCENE=pin-scrollview`) as well as asserted here: with
   * the fix, the `0` key's bottom edge lands at 778pt of an 844pt frame in BOTH the ScrollView screen
   * and a pushed route, with an identical 66pt gap beneath it.
   */
  it('the screens that render the PIN inside a ScrollView give it the viewport', () => {
    for (const screen of ['app/card-detail.tsx', 'app/vault-detail.tsx'] as const) {
      const src = read(screen);
      const code = codeOnly(src);
      expect(code, `${screen} has no pinStepContent style`).toMatch(/pinStepContent/);
      expect(
        code,
        `${screen} must apply pinStepContent to the ScrollView's contentContainerStyle, or the ` +
          'sheet has no height to push against and the panel floats mid-screen',
      ).toMatch(/contentContainerStyle=\{\[[\s\S]{0,400}?pinStepContent/);

      // The style itself has to actually grow. `padding: 0` alone would not anchor anything.
      const grows =
        /pinStepContent: \{[^}]*flexGrow: 1/.test(src) ||
        // vault-detail already carries flexGrow on the base `content` style it composes with.
        (/content: \{[^}]*flexGrow: 1/.test(src) && /pinStepContent: \{/.test(src));
      expect(grows, `${screen}: the PIN step container does not grow to the viewport`).toBe(true);
    }
  });

  it('card-detail decides it is a PIN step from the mode, not a separate flag', () => {
    /*
     * Six PIN modes on one screen. A hand-maintained boolean would be one more thing to keep in step
     * with `setMode`, and missing it on one mode restores the old layout on exactly one screen —
     * which is how this defect survived five fixes.
     */
    const code = codeOnly(read('app/card-detail.tsx'));
    expect(code).toMatch(/const isPinStep\s*=/);
    expect(code, 'isPinStep should be derived from the mode name').toMatch(
      /mode\.endsWith\('-pin'\)/,
    );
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
    it('reserves tabBarClearance in a gate, not a bare constant', () => {
      const code = codeOnly(STEP_UP);
      expect(
        code,
        'a gate sheet must reserve tabBarClearance — the tab bar is absolutely positioned and ' +
          'overlays it, so a fixed paddingBottom hides the 0 and delete keys',
      ).toMatch(/sheetContext === 'gate' \? tabBarClearance/);
      expect(code, 'tabBarClearance must come from useScreenLayout').toMatch(
        /useScreenLayout\(\)/,
      );
    });

    it('does not copy CheckoutSheet\u2019s modal-only bottom padding', () => {
      const code = codeOnly(STEP_UP);
      /*
       * `insets.bottom + …` is correct in a Modal, which covers the tab bar. Reintroducing it in the
       * GATE branch would restore the lockout, so the absence of a raw inset read is the assertion —
       * this component takes its numbers from `useScreenLayout`, which knows about the bar.
       */
      expect(code).not.toMatch(/insets\.bottom/);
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


/**
 * ── THE FIFTH REPORT, AND THE FIRST ONE I CAUSED ─────────────────────────────
 *
 * > "cant my payment keyboard just be consistent why is bill payment different this one different
 * > and card different"
 *
 * Three PIN prompts, and by this point every assertion above passed: same boxes, same keys, same
 * panel radius, same grabber, same horizontal padding. The parts were identical and the screens
 * still were not, because the `sheet` presentation was written FOR the card gate and then handed
 * unchanged to the schedule flow, carrying two things only a gate needs:
 *
 *   1. A 56pt circled padlock in the space above the panel. The gate has nothing behind it — it is
 *      hiding the cards — so without a mark that area reads as a screen that failed to load. A bill
 *      schedule is a pushed screen the customer walked into deliberately; there the padlock is the
 *      single loudest difference from the checkout PIN and explains nothing.
 *   2. `tabBarClearance` (~106pt on Android with a gesture inset) under the keypad. Correct in
 *      `(tabs)/cards.tsx`, where the absolutely-positioned bar floats over the panel. `app/cable.tsx`
 *      and `app/electricity.tsx` are pushed routes with NO tab bar, so it left a band of dead space
 *      and lifted the keypad away from the thumb — the same defect as the original clip, arriving
 *      from the opposite direction, because the number was borrowed from a context instead of
 *      derived from this one.
 *
 * The fix is a declared context rather than a fourth appearance, and these assertions are about
 * WHICH CONTEXT GETS WHAT — the layer the previous four rounds never had a test for.
 */
describe('one PIN prompt, two declared contexts', () => {
  const STEP_UP = read('components/PinStepUp.tsx');
  const CODE = codeOnly(STEP_UP);

  it('defaults to the payment context, so a forgetful caller gets the consistent surface', () => {
    /*
     * Direction matters. If `gate` were the default, every new PIN prompt would inherit the special
     * case and this report would arrive a sixth time — which is precisely how the schedule flow got
     * the padlock in the first place.
     */
    expect(CODE, 'sheetContext must default to payment').toMatch(
      /sheetContext = 'payment'/,
    );
  });

  it('draws the lock mark only for a gate', () => {
    /*
     * Asserted on the CONDITION, not on the icon's presence: the mark has to stay in the file for the
     * gate, so "does PinStepUp contain a padlock" cannot distinguish the fix from the bug.
     */
    expect(CODE.indexOf('styles.lockMark'), 'the lock mark is gone entirely — the gate needs it')
      .toBeGreaterThan(-1);

    /*
     * Matched as one expression rather than by scanning the lines above the mark. The first version
     * of this searched a 400-character window and passed with the condition replaced by `true`,
     * because the window reached back far enough to catch the `sheetBottomInset` ternary — which
     * mentions the same context and decides something else entirely. A proximity check on a file
     * that discusses its own rule is not a check.
     */
    expect(
      CODE,
      'the lock mark must be gated directly on sheetContext === "gate"',
    ).toMatch(/\{sheetContext === 'gate' \? \(\s*<View style=\{\[styles\.lockMark/);
  });

  it('still anchors the panel to the bottom in both contexts', () => {
    /*
     * `sheetSpacer` is what pushes the panel down; the lock mark is only its passenger. Gating the
     * SPACER instead of its child would have put the keypad back mid-screen — the third report,
     * reintroduced while fixing the fifth.
     */
    const spacerAt = CODE.indexOf('<View style={styles.sheetSpacer}>');
    expect(
      spacerAt,
      'the spacer must be rendered plainly — finding it only in a conditional means the panel can ' +
        'ride back up the screen in one of the two contexts',
    ).toBeGreaterThan(-1);

    /*
     * The window between the outer `sheetFill` and the spacer is the only place a wrapping
     * conditional could sit, so that is where it is checked for.
     */
    const fillAt = CODE.indexOf('<View style={styles.sheetFill}>');
    expect(fillAt).toBeGreaterThan(-1);
    expect(
      CODE.slice(fillAt, spacerAt),
      'nothing may gate the spacer between sheetFill and the spacer itself',
    ).not.toMatch(/sheetContext/);
  });

  it('a payment sheet reserves the system inset plus the shared sheet constant', () => {
    expect(CODE, 'the payment branch must derive its own number, not borrow the gate\u2019s').toMatch(
      /: bottomPad \+ SHEET_BOTTOM_BREATHING_ROOM/,
    );
    expect(CODE, 'the constant must be imported from lib/layout, not retyped').toMatch(
      /import \{ SHEET_BOTTOM_BREATHING_ROOM \} from '@\/lib\/layout'/,
    );
  });

  it('and lands the keypad at exactly the height CheckoutSheet lands it', () => {
    /*
     * The customer-visible claim, checked as arithmetic rather than as prose.
     *
     * `CheckoutSheet` is a Modal and reads `insets.bottom`; `PinStepUp` reads `bottomPad` from
     * `useScreenLayout`. Those are the same number on a device only because `computeScreenLayout`
     * defines `bottomPad` as the bottom inset — so that identity is asserted here. If it ever
     * stopped holding, both files would still compile, both would still reference the same
     * constant, and the two keypads would quietly sit at different heights again.
     */
    expect(SHEET, 'CheckoutSheet must use the shared constant, not a bare + 16').toMatch(
      /paddingBottom: insets\.bottom \+ SHEET_BOTTOM_BREATHING_ROOM/,
    );

    for (const platform of ['ios', 'android'] as const) {
      for (const bottom of [0, 34, 48]) {
        const layout = computeScreenLayout(platform, { top: 47, bottom });
        expect(
          layout.bottomPad,
          `bottomPad must equal the bottom inset on ${platform} for the two sheets to agree`,
        ).toBe(bottom);
      }
    }
  });

  it('a gate reserves materially more, because a tab bar really is floating over it', () => {
    /*
     * The two contexts must not converge either. If they did, the gate would lose the clearance that
     * the fourth report was about and the `['', '0', 'del']` row would go back under the bar.
     */
    for (const platform of ['ios', 'android'] as const) {
      const layout = computeScreenLayout(platform, { top: 47, bottom: 34 });
      const gate = layout.tabBarClearance;
      const payment = layout.bottomPad + SHEET_BOTTOM_BREATHING_ROOM;
      expect(gate, `${platform}: a gate must clear the tab bar row on top of the inset`).toBeGreaterThan(
        payment + layout.tabBarRow - TAB_CONTENT_BREATHING_ROOM,
      );
    }
  });

  it('the card gate is the one caller that asks for the gate context', () => {
    const gate = codeOnly(read('components/SectionPinGate.tsx'));
    expect(gate, 'SectionPinGate must declare itself a gate').toMatch(/sheetContext="gate"/);
  });

  it('every screen but the card gate takes the default payment context', () => {
    /*
     * Stated as an absence, which is the only way to state it: the whole fix is that these screens
     * ask for nothing special. A future edit that "helpfully" passes `sheetContext="gate"` here —
     * because a PIN feels like a lock — would restore the padlock and the dead space together.
     *
     * `card-detail` and `vault-detail` joined this list when `inline` was removed. Their PIN prompts
     * are payment prompts: the customer walked into the screen and filled a form in, so there is no
     * "failed to load" impression for a padlock to correct, and there is no tab bar to clear.
     */
    for (const screen of [
      'app/cable.tsx',
      'app/electricity.tsx',
      'app/card-detail.tsx',
      'app/vault-detail.tsx',
    ] as const) {
      const src = codeOnly(read(screen));
      expect(src, `${screen} renders PinStepUp`).toMatch(/<PinStepUp/);
      expect(src, `${screen} must not opt into the gate chrome`).not.toMatch(/sheetContext/);
    }
  });

  it('no money-authorising screen asks for a PIN with a bare PinPad any more', () => {
    /*
     * `app/vault-detail.tsx` did — `<PinPad label="Enter PIN to deposit">` inside an amount card,
     * mid-scroll — for both the deposit and the withdrawal. That was a FOURTH distinct appearance of
     * the transaction PIN, on a screen that moves real money, and it is squarely inside "all pin on
     * the platform".
     *
     * `PinPad` is still correct where a PIN is being CHOSEN rather than used to authorise: `(auth)/
     * pin-setup.tsx` creating one, and `card-detail`'s card-PIN steps picking a POS PIN. Those are
     * form fields, not approvals, so this checks the two authorising screens specifically rather than
     * banning the component.
     */
    const vault = codeOnly(read('app/vault-detail.tsx'));
    expect(vault, 'vault-detail still authorises with a bare PinPad').not.toMatch(/<PinPad/);
    expect(vault).toMatch(/<PinStepUp/);
  });
});

/**
 * A separate defect found while fixing the one above, in the same few lines.
 *
 * The schedule PIN's summary read `autoRenewFrequency === 'weekly' ? 'every week' : 'every month'`.
 * That was correct when the only two intervals were weekly and monthly. Once `every_2_weeks` and
 * `every_3_weeks` shipped it told the customer "every month" about a schedule that was about to
 * renew every 14 days — on the one screen where they authorise the debit and the last screen where
 * they can still stop it.
 */
describe('the schedule PIN states the real interval', () => {
  for (const screen of ['app/cable.tsx', 'app/electricity.tsx'] as const) {
    it(`${screen} names the cadence from cadencePhrase, not a weekly/monthly ternary`, () => {
      const src = codeOnly(read(screen));
      expect(src, `${screen} still hardcodes two intervals`).not.toMatch(
        /'every week' : 'every month'/,
      );
      expect(src, `${screen} must render the interval it is about to schedule`).toMatch(
        /cadencePhrase\(autoRenewFrequency\)/,
      );
    });
  }
});


/**
 * ── THE SEVENTH REPORT: WHAT SITS ABOVE THE BOXES ────────────────────────────
 *
 * > "the pin still differs look at how airtime pin is like standard"
 *
 * Everything this file already asserts was passing. The panel, the radius, the grabber, the
 * horizontal padding, the bottom inset, the boxes, the dot, the wash, the key rows, the pressed
 * transform, the delete glyph — all compared value for value, all identical.
 *
 * And the two prompts still did not look the same, because of the one region no assertion covered:
 * the area ABOVE the boxes.
 *
 *   • Airtime and data (`CheckoutSheet`): a plain row — back arrow, the word ENTER PIN in uppercase
 *     muted 13pt, a spacer to keep it centred. Nothing else.
 *   • Everything else (`PinStepUp`): a tinted, bordered card containing a circled shield icon, a
 *     bold 15pt title and two lines of body.
 *
 * A shield in a coloured box is not a detail. It was the most prominent element on the screen, and
 * it is why a card PIN and a checkout PIN read as two different products however exactly the keypad
 * beneath them matched. Six rounds of this were spent comparing the parts that were already the
 * same.
 *
 * So these assertions compare the HEADER, the way the ones above compare the boxes.
 */
describe('the region above the boxes is the same object too', () => {
  const STEP_UP = read('components/PinStepUp.tsx');
  const CODE = codeOnly(STEP_UP);

  it('draws CheckoutSheet\u2019s header row, not a card', () => {
    expect(CODE, 'PinStepUp should render the shared header').toMatch(/styles\.pinHeader/);
    expect(CODE, 'and the shared header title').toMatch(/styles\.pinHeaderTitle/);
    expect(CODE, 'the words a customer reads on the checkout PIN').toMatch(/>Enter PIN</);
  });

  it('the header row and its title match CheckoutSheet value for value', () => {
    for (const prop of ['flexDirection', 'alignItems', 'justifyContent'] as const) {
      // Non-numeric, so compared as raw declarations rather than through styleNumber.
      const mine = /pinHeader: \{([^}]*)\}/.exec(STEP_UP)?.[1] ?? '';
      const theirs = /pinHeader: \{([^}]*)\}/.exec(SHEET)?.[1] ?? '';
      expect(mine).toContain(prop);
      expect(theirs).toContain(prop);
      expect(mine.trim(), 'the header row layout differs from CheckoutSheet').toBe(theirs.trim());
    }

    // CheckoutSheet's is called `title`; the same four declarations must hold.
    const mineTitle = /pinHeaderTitle: \{([\s\S]*?)\},/.exec(STEP_UP)?.[1] ?? '';
    const theirsTitle = /\n  title: \{([^}]*)\},/.exec(SHEET)?.[1] ?? '';
    expect(theirsTitle, 'CheckoutSheet title style not found').not.toBe('');
    for (const decl of [
      "fontFamily: 'PlusJakartaSans_600SemiBold'",
      'fontSize: 13',
      'letterSpacing: 0.3',
      "textTransform: 'uppercase'",
    ]) {
      expect(mineTitle.replace(/\s+/g, ' '), `PinStepUp header title is missing ${decl}`).toContain(
        decl,
      );
      expect(theirsTitle.replace(/\s+/g, ' '), `CheckoutSheet title changed: ${decl}`).toContain(
        decl,
      );
    }
  });

  it('no longer draws a shield, a tinted card or a second title', () => {
    /*
     * Asserted as absences, because each one is a thing somebody could reasonably re-add believing
     * it helps. The shield was the loud one; `reasonTitle` was "Confirm with your transaction PIN"
     * printed directly above a header that already says ENTER PIN — the same sentence twice.
     */
    expect(CODE, 'the shield icon is back').not.toMatch(/name="shield"/);
    expect(STEP_UP, 'the shield style is back').not.toMatch(/shield: \{/);
    expect(STEP_UP, 'the summary is in a bordered card again').not.toMatch(
      /reason: \{[\s\S]{0,200}?borderWidth/,
    );

    /*
     * The title is the one part that is CONDITIONAL rather than gone, and the distinction is
     * load-bearing.
     *
     * Removing it outright was the first attempt, and `cardPinSeparation.test.ts` caught it:
     * `app/card-detail.tsx`'s card-PIN flow asks for two different four-digit secrets in succession —
     * choose a card PIN for ATMs, then authorise with the transaction PIN — and the overridden title
     * is the only thing telling the customer to stop typing the one they just invented.
     *
     * So what must not come back is the title on the DEFAULT path, where it repeats the header. The
     * gate is the assertion.
     */
    expect(CODE, 'the default title is drawn again, repeating the header').toMatch(
      /title !== DEFAULT_PIN_TITLE \? \(/,
    );
  });

  it('still says WHAT is being authorised', () => {
    /*
     * The one thing that must survive the tidy-up. `CheckoutSheet` can omit the summary because its
     * review step showed the amount a moment earlier; these callers have no review step, so a card
     * withdrawal PIN has to name the card and the figure or the customer is approving something they
     * last saw on a different screen.
     */
    /*
     * Matched as the rendered Text node, not as the bare identifier. The first version asserted
     * `/\{summary\}/` and passed with the summary line deleted, because `summary` is also handed to
     * `<ProcessingOverlay summary={summary} />` further down — a prop on a component that only
     * appears once a request is in flight. The customer reads the header and the boxes; an assertion
     * satisfied by a spinner's label proves nothing about that.
     */
    expect(CODE, 'the summary line is gone — the customer cannot see what they are approving').toMatch(
      /<Text style=\{\[styles\.reasonBody[^>]*>\{summary\}<\/Text>/,
    );
    expect(CODE, 'the optional note must still render').toMatch(
      /<Text style=\{\[styles\.reasonNote[^>]*>\{note\}<\/Text>/,
    );
  });

  it('offers a back arrow only where there is somewhere to go back to', () => {
    /*
     * `CheckoutSheet` always has one, because a review step always precedes it. A gate has no
     * previous step — its escape is the tab bar, which is why it is not a modal — and an arrow that
     * does nothing on the one screen whose message is "you cannot pass yet" is worse than none.
     *
     * The spacer is what keeps the title centred in both cases; without it the header would shift
     * depending on whether the caller passed a handler.
     */
    expect(CODE).toMatch(/\{onBack \? \(/);
    expect(CODE, 'the title must stay centred when there is no arrow').toMatch(
      /\) : \(\s*<View style=\{\{ width: 20 \}\} \/>\s*\)/,
    );
  });
});

/**
 * One choice, one figure.
 *
 * The cable schedule button read `Schedule ₦{planAmount}` — the BASE price — while the package list
 * above it renders `utilityCharge(p.amount, fee).total`. So a customer selected a bouquet priced
 * "₦4,600" and the control they press offered to "Schedule ₦4,400 monthly": two figures for one
 * choice, on the screen where they commit to a recurring debit, with the smaller one on the button.
 *
 * The list's figure is the honest one, and its own comment says why — "ONE price per package, and it
 * is the price that leaves the wallet". A renewal debits the total every period.
 */
describe('the schedule button quotes what will actually be debited', () => {
  const CABLE = codeOnly(read('app/cable.tsx'));

  it('uses the fee-inclusive total, not the base price', () => {
    expect(CABLE, 'the button must not quote the bare package price').not.toMatch(
      /Schedule ₦\$\{planAmount\.toLocaleString\(\)\}/,
    );
    expect(CABLE).toMatch(/Schedule ₦\$\{\(payableTotal \?\? planAmount\)\.toLocaleString\(\)\}/);
  });

  it('falls back to the base price only when no total can be computed', () => {
    /*
     * `payableTotal` is null when the convenience fee cannot be quoted, and the package list drops to
     * the base price in exactly that case rather than guessing a total. The two must agree on the
     * fallback as well as on the happy path.
     */
    expect(CABLE).toMatch(/if \(!canQuoteTotal\(utilityFee\.fee\)\) return null;/);
    expect(CABLE).toMatch(/canQuoteTotal\(utilityFee\.fee\) \? charge\.total : p\.amount/);
  });
});

/**
 * The interval and date controls have to be where the customer is looking.
 *
 * Reported as "someone can't still pick date, week" — about controls that had shipped and worked.
 * They rendered AFTER the package list, and DStv publishes a dozen bouquets, so on a phone the
 * frequency chips and the first-payment row sat several screens below the fold while the sticky CTA
 * read "Schedule ₦4,400 monthly". The screen asserted a monthly cadence and hid the only control
 * that could change it.
 */
describe('scheduling controls are reachable on the screen that schedules', () => {
  const CABLE = read('app/cable.tsx');
  const CODE = codeOnly(CABLE);

  it('renders the controls above the package list when the customer came to automate', () => {
    const block = CODE.indexOf('{automate ? autoRenewBlock : null}');
    const packages = CODE.indexOf('packages.map(');
    expect(block, 'the schedule-mode placement is missing').toBeGreaterThan(-1);
    expect(packages).toBeGreaterThan(-1);
    expect(
      block,
      'the interval and date controls still render below the bouquet list in schedule mode',
    ).toBeLessThan(packages);
  });

  it('keeps them below the list for an ordinary purchase', () => {
    // Auto-renew is an add-on there — you consider it once you know what you are buying.
    expect(CODE).toMatch(/\{automate \? null : autoRenewBlock\}/);
  });

  it('defines the block exactly once, so the two placements cannot drift', () => {
    /*
     * `AutoRenewToggle` carries eleven props. Rendering it twice would be two prop lists to keep in
     * step, and the first one to fall behind would be the one that only shows in schedule mode —
     * i.e. the one nobody reviewing a purchase would notice.
     */
    expect((CABLE.match(/<AutoRenewToggle/g) ?? []).length).toBe(1);
    expect(CODE).toMatch(/const autoRenewBlock = \(/);
  });
});
