import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { computeScreenLayout, SHEET_BOTTOM_BREATHING_ROOM, TAB_CONTENT_BREATHING_ROOM } from '../layout';

const ROOT = join(__dirname, '..', '..');
const read = (relative: string) => readFileSync(join(ROOT, relative), 'utf8');

const codeOnly = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ')
    .replace(/^\s*\*.*$/gm, ' ');

function styleNumber(source: string, block: string, prop: string): number | null {
  const at = source.indexOf(`${block}: {`);
  if (at === -1) return null;
  const body = source.slice(at, source.indexOf('}', at));
  const m = body.match(new RegExp(`${prop}:\\s*([\\d.]+)`));
  return m ? Number(m[1]) : null;
}

const KEYPAD = read('components/PinKeypad.tsx');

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
    const owners = uiFiles().filter((f) => /\['', '0', 'del'\]/.test(codeOnly(readFileSync(f, 'utf8'))));
    expect(
      owners.map((f) => f.slice(ROOT.length + 1)),
      'more than one component draws a PIN grid — that is the defect seven reports were about',
    ).toEqual(['components/PinKeypad.tsx']);
  });

  it('no other component styles PIN keys or boxes', () => {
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
      expect(code, `${caller} does not render PinKeypad`).toMatch(/<PinKeypad[\s/>]/);
      expect(code, `${caller} does not render the shared header`).toMatch(/<PinPromptHeader[\s/>]/);
    }
  });

  it('and PinSheet does too, so setting up face unlock looks the same', () => {
    expect(codeOnly(read('components/PinSheet.tsx'))).toMatch(/<PinKeypad[\s/>]/);
  });

  it('nothing raises the system keyboard for a PIN, including the ones being CHOSEN', () => {
    for (const caller of [
      'components/PinKeypad.tsx',
      'components/CheckoutSheet.tsx',
      'components/PinStepUp.tsx',
      'components/PinSheet.tsx',
      'components/PinPad.tsx',
    ] as const) {
      expect(codeOnly(read(caller)), `${caller} uses a TextInput for a PIN`).not.toMatch(/TextInput/);
    }
  });

  it('the PIN-choosing prompt renders the shared keypad too', () => {
    const code = codeOnly(read('components/PinPad.tsx'));
    expect(code, 'PinPad does not render PinKeypad').toMatch(/<PinKeypad[\s/>]/);
    expect(code, 'PinPad still draws its own indicator').not.toMatch(/borderRadius: 7/);
  });

  it('the PIN-setup screen can still fit the keypad it just grew', () => {
    const src = read('app/(auth)/pin-setup.tsx');
    const code = codeOnly(src);
    const scrollClose = code.indexOf('</ScrollView>');
    const padAt = code.indexOf('<PinPad');
    expect(scrollClose, 'the copy is not in a scrollable region').toBeGreaterThan(-1);
    expect(padAt).toBeGreaterThan(-1);
    expect(padAt, 'the keypad must sit OUTSIDE the scrollable region').toBeGreaterThan(scrollClose);
    expect(src).toMatch(/padContainer: \{[^}]*flexShrink: 0/);
    expect(src, 'the copy region must be allowed to yield').toMatch(
      /copyScroll: \{[^}]*flexShrink: 1/,
    );
  });

  it('both screens that CHOOSE a PIN go through it, so neither keeps a keyboard', () => {
    for (const screen of ['app/(auth)/pin-setup.tsx', 'app/card-detail.tsx'] as const) {
      const code = codeOnly(read(screen));
      expect(code, `${screen} does not render PinPad`).toMatch(/<PinPad[\s/>]/);
      expect(code, `${screen} raises a keyboard for a PIN itself`).not.toMatch(
        /keyboardType="number-pad"/,
      );
    }
  });

  it('the two PIN_LENGTH constants cannot disagree', () => {
    expect(KEYPAD).toMatch(/export const PIN_LENGTH = 4;/);
    expect(codeOnly(read('components/CheckoutSheet.tsx'))).toMatch(
      /const PIN_LENGTH = SHARED_PIN_LENGTH;/,
    );
  });
});

describe('the keys look like a bank keypad', () => {
  it('is a circle: width, height and twice the radius all agree', () => {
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
    const key = styleNumber(KEYPAD, 'key', 'width') ?? 0;
    const gap = styleNumber(KEYPAD, 'keyRow', 'gap') ?? 0;
    expect(key * 3 + gap * 2).toBeLessThanOrEqual(350);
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
    expect(codeOnly(KEYPAD)).toMatch(/ImpactFeedbackStyle\.Light : Haptics\.ImpactFeedbackStyle\.Medium/);
  });

  it('a missing vibrator cannot crash the keypad', () => {
    const code = codeOnly(KEYPAD);
    for (const call of code.match(/Haptics\.\w+Async\([^)]*\)[^;]*/g) ?? []) {
      expect(call, `unguarded haptic call: ${call}`).toMatch(/catch\(\(\) => \{\}\)/);
    }
  });

  it('a rejected PIN shakes horizontally, on the native driver', () => {
    const code = codeOnly(KEYPAD);
    expect(code).toMatch(/Animated\.sequence\(/);
    expect(code, 'the shake must move the boxes sideways').toMatch(/translateX: shake/);
    expect(code).toMatch(/useNativeDriver: true/);
    expect(code, 'the shake must not run on every render').toMatch(/\}, \[value, error, shake\]\)/);
  });

  it('and buzzes as an error, not as a keypress', () => {
    expect(codeOnly(KEYPAD)).toMatch(/NotificationFeedbackType\.Error/);
  });

  it('every prompt clears its digits through the one shared rule', () => {
    for (const caller of [
      'components/PinStepUp.tsx',
      'components/CheckoutSheet.tsx',
      'components/PinSheet.tsx',
      'components/PinPad.tsx',
    ] as const) {
      const code = codeOnly(read(caller));
      expect(code, `${caller} does not use the shared PIN-digit rule`).toMatch(
        /usePinDigits\(\{[\s\S]{0,80}?error/,
      );
      expect(code, `${caller} keeps a private copy of the rejection guard`).not.toMatch(
        /handledFailure/,
      );
    }
  });

  it('the rule lives in exactly one place', () => {
    const owners = uiFiles().filter((f) => /handledFailure/.test(codeOnly(readFileSync(f, 'utf8'))));
    expect(
      owners.map((f) => f.slice(ROOT.length + 1)),
      'a component is re-implementing the clear-on-rejection guard',
    ).toEqual([]);
    expect(codeOnly(read('hooks/usePinDigits.ts'))).toMatch(/handledFailure\.current = true;/);
  });
});

describe('the header, and the way out on iOS', () => {
  it('is one component, not a row copied into each prompt', () => {
    expect(KEYPAD).toMatch(/export function PinPromptHeader/);
  });

  it('draws a back arrow whenever a caller can honour one', () => {
    const code = codeOnly(KEYPAD);
    expect(code).toMatch(/\{onBack \? \(/);
    expect(code).toMatch(/name="arrow-left"/);
  });

  it('keeps ENTER PIN centred whether or not the arrow is drawn', () => {
    expect(codeOnly(KEYPAD)).toMatch(/\) : \(\s*<View style=\{\{ width: 20 \}\} \/>\s*\)/);
  });

  it('the transfer sheet still offers its way back to the summary', () => {
    expect(codeOnly(read('components/CheckoutSheet.tsx'))).toMatch(
      /<PinPromptHeader onBack=\{onBack\}/,
    );
  });

  it('EVERY prompt a customer can back out of actually passes a handler', () => {
    const callers = [
      'app/card-detail.tsx',
      'app/vault-detail.tsx',
      'app/cable.tsx',
      'app/electricity.tsx',
    ] as const;
    for (const screen of callers) {
      const src = codeOnly(read(screen));
      const blocks = src.match(/<PinStepUp[\s\S]*?\/>/g) ?? [];
      expect(blocks.length, `${screen} renders no PinStepUp`).toBeGreaterThan(0);
      blocks.forEach((block, i) => {
        expect(block, `${screen}: PinStepUp #${i + 1} has no way back`).toMatch(/onBack=\{/);
      });
    }
  });

  it('the card gate deliberately has none', () => {
    expect(codeOnly(read('components/SectionPinGate.tsx'))).not.toMatch(/onBack=/);
  });
});

describe('the prompt sits at the bottom, under the thumb', () => {
  const STEP_UP = read('components/PinStepUp.tsx');

  it('rounds its top corners like a sheet and anchors itself down', () => {
    expect(styleNumber(STEP_UP, 'sheetPanel', 'borderTopLeftRadius')).toBe(26);
    expect(styleNumber(STEP_UP, 'sheetSpacer', 'flexGrow')).toBe(1);
    expect(styleNumber(STEP_UP, 'sheetSpacer', 'flexShrink')).toBe(1);
  });

  it('lets the PANEL shrink too, or the keypad runs off the bottom of the screen', () => {
    expect(styleNumber(STEP_UP, 'sheetPanel', 'flexShrink')).toBe(1);
  });

  it('scrolls the COPY, never the keypad', () => {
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
    const code = codeOnly(STEP_UP);
    expect(code).not.toMatch(/presentation\??:/);
    expect(code).not.toMatch(/'inline'/);
  });

  describe('and clears whatever is actually below it', () => {
    it('a gate reserves the floating tab bar; a payment reserves the system inset', () => {
      const code = codeOnly(STEP_UP);
      expect(code).toMatch(/sheetContext === 'gate' \? tabBarClearance/);
      expect(code).toMatch(/: bottomPad \+ SHEET_BOTTOM_BREATHING_ROOM/);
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

  it('draws no lock mark at all any more', () => {
    expect(CODE).not.toMatch(/styles\.lockMark/);
    expect(CODE).not.toMatch(/lockMark: \{/);
  });

  it('still anchors the panel, with no context branch above the spacer', () => {
    const spacerAt = CODE.indexOf('<View style={styles.sheetSpacer}');
    const fillAt = CODE.indexOf('<View style={styles.sheetFill}>');
    expect(spacerAt).toBeGreaterThan(-1);
    expect(CODE.slice(fillAt, spacerAt)).not.toMatch(/sheetContext/);
  });

  it('the spacer yields before the panel, so content is never what gets clipped', () => {
    expect(CODE).toMatch(/sheetSpacer: \{[^}]*flexBasis: 0/);
    expect(CODE).toMatch(/sheetCopy: \{[^}]*flexShrink: 0/);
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
