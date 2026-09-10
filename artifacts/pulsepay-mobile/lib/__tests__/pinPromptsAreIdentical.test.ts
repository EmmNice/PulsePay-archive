/**
 * There is ONE transaction-PIN control in this app, and these tests are about keeping it that way.
 *
 * ## Seven reports, one cause
 *
 * This file used to compare two implementations field by field, and it grew a section per round:
 *
 *   1. *"the pin you put for before you view card, is that static own? I don't like that, use the
 *      normal one transaction has"* — `CheckoutSheet` drew 54×60 boxes with a dot; `PinKeypad` drew
 *      14px hollow circles.
 *   2. *"this pin side doesn't look standard like how transfer and bill payment pin flow is"* — the
 *      keypads were moved onto one component. The premise was wrong: `CheckoutSheet` carried a
 *      private copy, so the change delivered the reasoning without the outcome.
 *   3. *"for the card session pin … use the current pin flow that transfers and bill payments uses"*
 *      — the parts were identical by then; what differed was WHERE the keypad sat. Top-aligned in a
 *      scroll view versus a bottom sheet.
 *   4. A LOCKOUT: the sheet reserved a fixed `paddingBottom` under a floating tab bar, so the
 *      `['', '0', 'del']` row was covered. A PIN containing a zero could not be typed at all.
 *   5. *"cant my payment keyboard just be consistent"* — the schedule PIN inherited the card gate's
 *      padlock and its tab-bar clearance on a screen with no tab bar.
 *   6. *"use the one thats on transfer for all pin on the platform"* — all six card prompts were
 *      still the top-aligned layout, because `sheet` was opt-in and every previous fix had moved one
 *      caller instead of the default.
 *   7. *"the pin still differs look at how airtime pin is like standard"* — everything below the
 *      boxes matched and the region ABOVE them did not: a shield in a tinted card versus a plain
 *      ENTER PIN row.
 *
 * Every round was spent keeping two copies in step, and the copies were the defect. **A test that
 * compares two implementations is a workaround for having two.** `CheckoutSheet`'s private header,
 * boxes, error line and 3×4 grid are gone; it renders `PinKeypad` and `PinPromptHeader` like
 * everything else. Ten orphaned style blocks went with them.
 *
 * So these assertions no longer compare — they establish that there is one implementation and that
 * nothing has grown a second. That is a stronger property and a much shorter file.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { computeScreenLayout, SHEET_BOTTOM_BREATHING_ROOM, TAB_CONTENT_BREATHING_ROOM } from '../layout';

const ROOT = join(__dirname, '..', '..');
const read = (relative: string) => readFileSync(join(ROOT, relative), 'utf8');

/** Source with comments removed, so prose about a rule is never mistaken for a breach of it. */
const codeOnly = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ')
    .replace(/^\s*\*.*$/gm, ' ');

/** Pull a numeric style property out of a StyleSheet block, e.g. `box: { width: 54 ... }`. */
function styleNumber(source: string, block: string, prop: string): number | null {
  const at = source.indexOf(`${block}: {`);
  if (at === -1) return null;
  const body = source.slice(at, source.indexOf('}', at));
  const m = body.match(new RegExp(`${prop}:\\s*([\\d.]+)`));
  return m ? Number(m[1]) : null;
}

const KEYPAD = read('components/PinKeypad.tsx');

/** Every screen and component that could grow a keypad of its own. */
function uiFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === '__tests__' || entry === 'node_modules' || entry.startsWith('.')) continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry)) out.push(full);
    }
  };
  for (const dir of ['app', 'components']) walk(join(ROOT, dir));
  return out;
}

describe('exactly one keypad exists', () => {
  it('only PinKeypad declares the 3\u00d74 grid', () => {
    /*
     * THE assertion this file exists for now. `['', '0', 'del']` is the signature of the bottom row,
     * and it appeared in two files for as long as the complaint kept coming back.
     */
    /*
     * Scanned against CODE, not raw source. The first version read the files whole and reported
     * `PinStepUp` as a second keypad owner — because two of its docblocks quote the row while
     * explaining the lockout it caused. A rule that cannot be written down without breaking itself is
     * a rule somebody deletes.
     */
    const owners = uiFiles().filter((f) => /\['', '0', 'del'\]/.test(codeOnly(readFileSync(f, 'utf8'))));
    expect(
      owners.map((f) => f.slice(ROOT.length + 1)),
      'more than one component draws a PIN grid — that is the defect seven reports were about',
    ).toEqual(['components/PinKeypad.tsx']);
  });

  it('no other component styles PIN keys or boxes', () => {
    /*
     * Styles outlive the JSX that used them. `CheckoutSheet` kept ten of these after its keypad was
     * replaced, and an unused `key: { ... }` block in the file that historically diverged is the next
     * divergence already written.
     */
    for (const file of uiFiles()) {
      if (file.endsWith('PinKeypad.tsx')) continue;
      const src = readFileSync(file, 'utf8');
      const rel = file.slice(ROOT.length + 1);
      for (const style of ['keyRow', 'keySpacer', 'keyText', 'boxDot']) {
        expect(src, `${rel} still declares a ${style} style`).not.toMatch(
          new RegExp(`^\\s+${style}: \\{`, 'm'),
        );
      }
    }
  });

  it('the transfer sheet and the step-up prompt both render the shared parts', () => {
    for (const caller of ['components/CheckoutSheet.tsx', 'components/PinStepUp.tsx'] as const) {
      const code = codeOnly(read(caller));
      /*
       * The trailing character class is not pedantry. `/<PinKeypad/` alone is satisfied by
       * `<PinKeypadXX`, so a caller could render something else entirely — or a renamed local copy —
       * and this assertion would still pass. Mutation-testing this file is what surfaced it: swapping
       * the element for `<PinKeypadXX` left all 116 tests green.
       */
      expect(code, `${caller} does not render PinKeypad`).toMatch(/<PinKeypad[\s/>]/);
      expect(code, `${caller} does not render the shared header`).toMatch(/<PinPromptHeader[\s/>]/);
    }
  });

  it('and PinSheet does too, so setting up face unlock looks the same', () => {
    expect(codeOnly(read('components/PinSheet.tsx'))).toMatch(/<PinKeypad[\s/>]/);
  });

  it('nothing raises the system keyboard for a transaction PIN', () => {
    /*
     * The OS keyboard puts a clipboard button — clipboard HISTORY on Samsung — a mic and an emoji
     * picker beside a secret that authorises a debit. Every money prompt draws its own keys.
     *
     * `components/PinPad.tsx` is deliberately excluded: it is a real `TextInput` and it is used for
     * CHOOSING a PIN (pin-setup, the card-PIN chooser), not for authorising money. Converting it was
     * tried once and reverted on instruction — see its docblock.
     */
    for (const caller of [
      'components/PinKeypad.tsx',
      'components/CheckoutSheet.tsx',
      'components/PinStepUp.tsx',
    ] as const) {
      expect(codeOnly(read(caller)), `${caller} uses a TextInput for a PIN`).not.toMatch(/TextInput/);
    }
  });

  it('the two PIN_LENGTH constants cannot disagree', () => {
    // They were `= 4` in two files. The boxes drawn by one and the completion test applied by the
    // other would diverge the moment either changed.
    expect(KEYPAD).toMatch(/export const PIN_LENGTH = 4;/);
    expect(codeOnly(read('components/CheckoutSheet.tsx'))).toMatch(
      /const PIN_LENGTH = SHARED_PIN_LENGTH;/,
    );
  });
});

describe('the keys look like a bank keypad', () => {
  it('is a circle: width, height and twice the radius all agree', () => {
    /*
     * They were `flex: 1` rectangles, 56 tall with a 16 radius — roughly 100×56, which is what a
     * calculator looks like. A circle has no orientation, so a 3×4 grid of them reads as a keypad at
     * a glance where a grid of wide rectangles reads as a list of buttons.
     *
     * Asserted as the relationship rather than the number, because that is what makes it a circle: a
     * flexed width cannot be one, and `borderRadius: 999` on a rectangle gives a stadium.
     */
    const w = styleNumber(KEYPAD, 'key', 'width');
    const h = styleNumber(KEYPAD, 'key', 'height');
    const r = styleNumber(KEYPAD, 'key', 'borderRadius');
    expect(w, 'the key has no fixed width, so it cannot be circular').not.toBeNull();
    expect(h).toBe(w);
    expect(r).toBe((w ?? 0) / 2);
  });

  it('the blank slot matches a key exactly, so the bottom row stays aligned', () => {
    expect(styleNumber(KEYPAD, 'keySpacer', 'width')).toBe(styleNumber(KEYPAD, 'key', 'width'));
    expect(styleNumber(KEYPAD, 'keySpacer', 'height')).toBe(styleNumber(KEYPAD, 'key', 'height'));
  });

  it('three keys and their gaps fit a narrow phone', () => {
    /*
     * The constraint behind the chosen size. A 390pt screen less the sheet's 20pt padding either side
     * leaves 350pt; three keys plus two gaps must fit inside it, or the row wraps and the keypad
     * becomes four rows of two.
     */
    const key = styleNumber(KEYPAD, 'key', 'width') ?? 0;
    const gap = styleNumber(KEYPAD, 'keyRow', 'gap') ?? 0;
    expect(key * 3 + gap * 2).toBeLessThanOrEqual(350);
    // And comfortably above the 44pt minimum touch target on both platforms.
    expect(key).toBeGreaterThanOrEqual(44);
  });

  it('the row is centred, so spare width becomes margin and not wider keys', () => {
    expect(KEYPAD).toMatch(/keyRow: \{[^}]*justifyContent: 'center'/);
  });
});

describe('pressing and failing both feel like something', () => {
  it('every key press fires a haptic', () => {
    expect(codeOnly(KEYPAD)).toMatch(/Haptics\.impactAsync\(/);
  });

  it('a digit feels heavier than a delete', () => {
    // Entering a digit is the committing action; taking one back should not feel the same.
    expect(codeOnly(KEYPAD)).toMatch(/ImpactFeedbackStyle\.Light : Haptics\.ImpactFeedbackStyle\.Medium/);
  });

  it('a missing vibrator cannot crash the keypad', () => {
    /*
     * `expo-haptics` rejects on a device with no vibrator and on a simulator. An unhandled rejection
     * in a key handler is a red screen in development and a silent crash report in production — over
     * a buzz.
     */
    const code = codeOnly(KEYPAD);
    for (const call of code.match(/Haptics\.\w+Async\([^)]*\)[^;]*/g) ?? []) {
      expect(call, `unguarded haptic call: ${call}`).toMatch(/catch\(\(\) => \{\}\)/);
    }
  });

  it('a rejected PIN shakes horizontally, on the native driver', () => {
    const code = codeOnly(KEYPAD);
    expect(code).toMatch(/Animated\.sequence\(/);
    expect(code, 'the shake must move the boxes sideways').toMatch(/translateX: shake/);
    /*
     * `useNativeDriver` because a transform is what it exists for. A JS-driven shake stutters on a
     * mid-range Android, and a stuttering error animation reads as the app malfunctioning rather than
     * as the PIN being wrong.
     */
    expect(code).toMatch(/useNativeDriver: true/);
    /*
     * Keyed on the digits as well as the message. `[error, shake]` alone shook exactly once per
     * session, because `WRONG_PIN` is one constant sentence — see `pinRejectionFeedback.test.ts`,
     * which owns that property in detail.
     */
    expect(code, 'the shake must not run on every render').toMatch(/\}, \[value, error, shake\]\)/);
  });

  it('and buzzes as an error, not as a keypress', () => {
    expect(codeOnly(KEYPAD)).toMatch(/NotificationFeedbackType\.Error/);
  });

  it('the digits are cleared by the caller, because the keypad is controlled', () => {
    /*
     * The keypad clearing its own input would fight the parent for ownership of it — and the parent is
     * the one that knows a request came back. Both callers clear, and both key it on the ATTEMPT
     * rather than on the error string; `pinRejectionFeedback.test.ts` pins that down.
     */
    for (const caller of ['components/PinStepUp.tsx', 'components/CheckoutSheet.tsx'] as const) {
      const code = codeOnly(read(caller));
      expect(code, `${caller} does not clear the digits`).toMatch(/setPin\(''\)/);
      expect(code, `${caller} clears on the message, not the attempt`).toMatch(/handledFailure/);
    }
  });
});

describe('the header, and the way out on iOS', () => {
  it('is one component, not a row copied into each prompt', () => {
    expect(KEYPAD).toMatch(/export function PinPromptHeader/);
  });

  it('draws a back arrow whenever a caller can honour one', () => {
    /*
     * Reported as "some pad no back arrow". Android has a system back gesture; iOS has neither that
     * nor a hardware button, so a full-screen PIN step with no arrow is a dead end whose only exit is
     * killing the app.
     */
    const code = codeOnly(KEYPAD);
    expect(code).toMatch(/\{onBack \? \(/);
    expect(code).toMatch(/name="arrow-left"/);
  });

  it('keeps ENTER PIN centred whether or not the arrow is drawn', () => {
    // Without the spacer the title shifts depending on whether the caller passed a handler.
    expect(codeOnly(KEYPAD)).toMatch(/\) : \(\s*<View style=\{\{ width: 20 \}\} \/>\s*\)/);
  });

  it('the transfer sheet still offers its way back to the summary', () => {
    expect(codeOnly(read('components/CheckoutSheet.tsx'))).toMatch(
      /<PinPromptHeader onBack=\{onBack\}/,
    );
  });

  it('EVERY prompt a customer can back out of actually passes a handler', () => {
    /*
     * The assertion that was missing, and its absence is instructive. `PinPromptHeader` renders the
     * arrow when `onBack` is supplied, and the tests above prove that thoroughly — but NO CALLER
     * SUPPLIED IT. `PinStepUp` accepted the prop and every screen omitted it, so the arrow existed
     * only in `CheckoutSheet` and the reported defect, "some pad no back arrow", survived a change
     * whose entire purpose was to fix it.
     *
     * A capability with no caller is not a feature. This walks the screens instead of the component.
     */
    const callers = [
      'app/card-detail.tsx',
      'app/vault-detail.tsx',
      'app/cable.tsx',
      'app/electricity.tsx',
    ] as const;
    for (const screen of callers) {
      const src = codeOnly(read(screen));
      /* Every <PinStepUp ... /> block on the screen, so one wired site cannot cover an unwired one. */
      const blocks = src.match(/<PinStepUp[\s\S]*?\/>/g) ?? [];
      expect(blocks.length, `${screen} renders no PinStepUp`).toBeGreaterThan(0);
      blocks.forEach((block, i) => {
        expect(block, `${screen}: PinStepUp #${i + 1} has no way back`).toMatch(/onBack=\{/);
      });
    }
  });

  it('the card gate deliberately has none', () => {
    /*
     * `SectionPinGate` has no previous step — its way out is the tab bar, which is why that prompt is
     * not a modal. An arrow that does nothing on the one screen whose message is "you cannot pass
     * yet" is worse than no arrow.
     */
    expect(codeOnly(read('components/SectionPinGate.tsx'))).not.toMatch(/onBack=/);
  });
});

describe('the prompt sits at the bottom, under the thumb', () => {
  const STEP_UP = read('components/PinStepUp.tsx');

  it('rounds its top corners like a sheet and anchors itself down', () => {
    expect(styleNumber(STEP_UP, 'sheetPanel', 'borderTopLeftRadius')).toBe(26);
    expect(styleNumber(STEP_UP, 'sheetSpacer', 'flexGrow')).toBe(1);
    // The spacer yields before the panel does, so the keypad is never what gets squeezed.
    expect(styleNumber(STEP_UP, 'sheetSpacer', 'flexShrink')).toBe(1);
  });

  it('lets the PANEL shrink too, or the keypad runs off the bottom of the screen', () => {
    /*
     * The bug this pins was reported with a screenshot: the last step of the card-PIN flow showed
     * keypad rows 1–6 and then a strip of unreadable glyph fragments. Those fragments were the TOP
     * EDGE of the 7-8-9 row, sliced by the bottom of the display.
     *
     * The spacer shrinking (asserted above) is only half of it. `sheetPanel` had no `flexShrink`, so
     * once the spacer reached zero the panel kept its full intrinsic height and simply overflowed —
     * and the overflow is the keypad, because it is the last thing in the panel. Any caller with
     * enough copy above the dots triggered it, and that step is the wordiest in the app.
     */
    expect(styleNumber(STEP_UP, 'sheetPanel', 'flexShrink')).toBe(1);
  });

  it('scrolls the COPY, never the keypad', () => {
    /*
     * The ordering that makes the fix correct rather than merely different. When there is not enough
     * room, something has to give: it must be the explanatory text the customer has already read, and
     * never the control they are trying to use.
     *
     * Asserted structurally — the scrollable region closes BEFORE `{body}`, which is the dots and the
     * keypad. A future edit that moves `{body}` inside the ScrollView would restore the original
     * defect in a subtler form: the keypad would still be reachable, but only by scrolling a sheet
     * that gives no sign it scrolls.
     */
    const code = codeOnly(STEP_UP);
    const scrollClose = code.indexOf('</ScrollView>');
    const bodyAt = code.indexOf('{body}');
    expect(scrollClose, 'the copy is not in a scrollable region').toBeGreaterThan(-1);
    expect(bodyAt).toBeGreaterThan(-1);
    expect(bodyAt, 'the keypad must sit OUTSIDE the scrollable region').toBeGreaterThan(scrollClose);
  });

  it('is NOT a modal, so the tab bar stays reachable', () => {
    const code = codeOnly(STEP_UP);
    expect(code).not.toMatch(/<Modal/);
    expect(code).not.toMatch(/scrim/);
  });

  it('there is no `presentation` prop to get wrong', () => {
    /*
     * It was `'inline' | 'sheet'`, defaulting to inline — so six card prompts stayed top-aligned
     * through five fixes. An enum with one legitimate value is a prop that exists to be set wrongly.
     *
     * ── `not.toMatch(/<ScrollView/)` WAS HERE, AND IT WAS THE WRONG TEST ──────────
     *
     * The deleted `inline` branch happened to be a ScrollView, so banning the component name was
     * used as a proxy for "that layout is gone". It is not the same claim. The property that matters
     * is that the prompt is bottom-anchored with no way to ask for the top-aligned version — which
     * the two assertions below, plus the sheet-anchoring tests above, state directly.
     *
     * Banning the name blocked the fix for a real defect: the keypad's last row was being sliced off
     * the bottom of the screen, and the remedy is a scrollable region around the COPY so the keypad
     * can stay put. `scrolls the COPY, never the keypad` above pins that the scroll region excludes
     * the keypad, which is the thing worth guarding.
     */
    const code = codeOnly(STEP_UP);
    expect(code).not.toMatch(/presentation\??:/);
    expect(code).not.toMatch(/'inline'/);
  });

  describe('and clears whatever is actually below it', () => {
    it('a gate reserves the floating tab bar; a payment reserves the system inset', () => {
      const code = codeOnly(STEP_UP);
      expect(code).toMatch(/sheetContext === 'gate' \? tabBarClearance/);
      expect(code).toMatch(/: bottomPad \+ SHEET_BOTTOM_BREATHING_ROOM/);
      // Never a raw inset read — the tab bar is absolutely positioned and overlays the panel.
      expect(code).not.toMatch(/insets\.bottom/);
      expect(code).not.toMatch(/paddingBottom:\s*\d+\s*,/);
    });

    it('tabBarClearance genuinely exceeds the bar on both platforms', () => {
      for (const platform of ['ios', 'android'] as const) {
        const l = computeScreenLayout(platform, { top: 47, bottom: 34 });
        expect(l.tabBarClearance).toBeGreaterThan(l.tabBarHeight);
        expect(l.tabBarHeight).toBeGreaterThanOrEqual(34);
      }
    });

    it('a gate reserves materially more than a payment', () => {
      for (const platform of ['ios', 'android'] as const) {
        const l = computeScreenLayout(platform, { top: 47, bottom: 34 });
        expect(l.tabBarClearance).toBeGreaterThan(
          l.bottomPad + SHEET_BOTTOM_BREATHING_ROOM + l.tabBarRow - TAB_CONTENT_BREATHING_ROOM,
        );
      }
    });

    it('bottomPad equals the system inset, which is what makes the two sheets agree', () => {
      for (const platform of ['ios', 'android'] as const) {
        for (const bottom of [0, 34, 48]) {
          expect(computeScreenLayout(platform, { top: 47, bottom }).bottomPad).toBe(bottom);
        }
      }
    });
  });

  it('the screens that render it inside a ScrollView give it the viewport', () => {
    /*
     * The sheet anchors with `flexGrow` on the space above the panel, and a ScrollView's content
     * container has no height of its own. Without this the panel sits under the summary mid-screen,
     * which is visually the layout that was removed.
     */
    for (const screen of ['app/card-detail.tsx', 'app/vault-detail.tsx'] as const) {
      const src = read(screen);
      expect(codeOnly(src), `${screen} has no pinStepContent style`).toMatch(/pinStepContent/);
      expect(codeOnly(src)).toMatch(/contentContainerStyle=\{\[[\s\S]{0,400}?pinStepContent/);
      const grows =
        /pinStepContent: \{[^}]*flexGrow: 1/.test(src) ||
        (/content: \{[^}]*flexGrow: 1/.test(src) && /pinStepContent: \{/.test(src));
      expect(grows, `${screen}: the PIN step container does not grow`).toBe(true);
    }
  });

  it('card-detail derives "is this a PIN step" from the mode, not a separate flag', () => {
    const code = codeOnly(read('app/card-detail.tsx'));
    expect(code).toMatch(/const isPinStep\s*=/);
    expect(code).toMatch(/mode\.endsWith\('-pin'\)/);
  });
});

describe('one context switch, defaulting to the common case', () => {
  const STEP_UP = read('components/PinStepUp.tsx');
  const CODE = codeOnly(STEP_UP);

  it('defaults to payment, so a forgetful caller gets the consistent surface', () => {
    expect(CODE).toMatch(/sheetContext = 'payment'/);
  });

  it('draws the lock mark only for a gate', () => {
    expect(CODE).toMatch(/\{sheetContext === 'gate' \? \(\s*<View style=\{\[styles\.lockMark/);
  });

  it('but always anchors the panel, in both contexts', () => {
    const spacerAt = CODE.indexOf('<View style={styles.sheetSpacer}>');
    const fillAt = CODE.indexOf('<View style={styles.sheetFill}>');
    expect(spacerAt).toBeGreaterThan(-1);
    expect(CODE.slice(fillAt, spacerAt)).not.toMatch(/sheetContext/);
  });

  it('the card gate is the one caller that asks for the gate context', () => {
    expect(codeOnly(read('components/SectionPinGate.tsx'))).toMatch(/sheetContext="gate"/);
  });

  it('every other screen takes the default', () => {
    for (const screen of [
      'app/cable.tsx',
      'app/electricity.tsx',
      'app/card-detail.tsx',
      'app/vault-detail.tsx',
    ] as const) {
      const src = codeOnly(read(screen));
      expect(src, `${screen} renders PinStepUp`).toMatch(/<PinStepUp/);
      expect(src, `${screen} must not opt into gate chrome`).not.toMatch(/sheetContext/);
    }
  });

  it('an overridden title still renders, because two secrets are asked in succession', () => {
    /*
     * `card-detail`'s card-PIN flow asks for a new POS PIN and then the transaction PIN that
     * authorises it. The overridden title is the only thing telling the customer to stop typing the
     * one they just invented. Drawn for overrides only — the default would repeat the header.
     */
    expect(CODE).toMatch(/title !== DEFAULT_PIN_TITLE \? \(/);
    expect(STEP_UP).toMatch(/const DEFAULT_PIN_TITLE = 'Confirm with your transaction PIN'/);
  });

  it('and the summary is always shown, because there is no review step before it', () => {
    expect(CODE).toMatch(/<Text style=\{\[styles\.reasonBody[^>]*>\{summary\}<\/Text>/);
    expect(CODE, 'the shield card must not come back').not.toMatch(/name="shield"/);
  });
});

describe('vault money steps use the shared prompt', () => {
  it('no longer authorises a deposit or withdrawal with a bare PinPad', () => {
    const vault = codeOnly(read('app/vault-detail.tsx'));
    expect(vault).not.toMatch(/<PinPad/);
    expect(vault).toMatch(/<PinStepUp/);
  });
});
