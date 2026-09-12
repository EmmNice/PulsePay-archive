/**
 * Green means money arrived. A completed operation is brand coral.
 *
 * ## What was reported
 *
 * A screenshot of the airtime success screen: a bright green disc, a bright green tick
 * and a green "Completed" pill, in a product whose entire palette is coral. Green is not
 * a PulsePay colour, and a confirmation screen is the most memorable moment the app has —
 * it was the one place the brand vanished completely.
 *
 * ## Why this needed a rule and not a repaint
 *
 * `colors.success` was doing two unrelated jobs with one value. It coloured the tick on
 * every confirmation in the product AND it coloured a credit amount in the transaction
 * list. Only the second is information: green-for-in against neutral-for-out is read
 * before any word is, and there is no coral substitute, because coral is already the
 * colour of every button on the screen — a coral credit amount would look tappable and
 * would collapse the distinction between money in and money out.
 *
 * So the token was split by meaning rather than repainted:
 *
 *     success / successForeground   an operation completed. BRAND CORAL.
 *     credit  / creditForeground    money came in. GREEN, and only here.
 *
 * Splitting at the token flipped ~35 confirmation surfaces at once, which is the point:
 * a convention that lives in 35 call sites is a convention until the next person reaches
 * for `colors.success` on a success screen. This file is what makes it a rule — most
 * importantly the allowlist below, which is the only place `credit` may be used.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MOBILE = path.resolve(__dirname, '..', '..');
const WEB = path.resolve(MOBILE, '..', 'pulsepay-web');

/**
 * Comments stripped before ANY match in this file, without exception.
 *
 * Load-bearing here more than anywhere: the docblock on `success` in `constants/colors.ts`
 * quotes the retired greens by hex — "#187A4E light, #3DD68C dark" — while explaining why
 * they are gone. A scan that keeps comments finds the retired colour in its own obituary
 * and reports the defect as still present.
 */
function code(...rel: string[]): string {
  return fs
    .readFileSync(path.join(...rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const palette = code(MOBILE, 'constants', 'colors.ts');

/** The token block for one theme, comments already gone. */
function theme(name: 'light' | 'dark'): Record<string, string> {
  const at = palette.indexOf(`${name}: {`);
  expect(at, `no ${name} theme in colors.ts`).toBeGreaterThan(-1);
  const block = palette.slice(at, palette.indexOf('\n  },', at));
  return Object.fromEntries(
    [...block.matchAll(/(\w+):\s*'(#[0-9A-Fa-f]{6})'/g)].map((m) => [m[1]!, m[2]!.toUpperCase()]),
  );
}

const light = theme('light');
const dark = theme('dark');

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as number[];

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Red channel dominant — the property "is this coral rather than green?". */
function isWarm(hex: string): boolean {
  const [r, g, b] = rgb(hex) as [number, number, number];
  return r > g && r > b;
}

function isGreen(hex: string): boolean {
  const [r, g, b] = rgb(hex) as [number, number, number];
  return g > r && g > b;
}

/** The greens that were retired as a success colour. */
const RETIRED = ['#187A4E', '#3DD68C', '#0F7A46'];

describe('the palette says which colour means what', () => {
  it('success is coral in both themes', () => {
    expect(isWarm(light.success!), `light success is ${light.success}`).toBe(true);
    expect(isWarm(dark.success!), `dark success is ${dark.success}`).toBe(true);
  });

  it('success is not one of the greens it replaced', () => {
    expect(RETIRED).not.toContain(light.success);
    expect(RETIRED).not.toContain(dark.success);
  });

  it('credit is green in both themes, and is the green success used to be', () => {
    /*
     * The green did not go away, it acquired a name that says what it is for. Asserting
     * the exact values matters here: this is the colour a customer reads a credit by,
     * and the split was supposed to move it, not redesign it.
     */
    expect(light.credit).toBe('#187A4E');
    expect(dark.credit).toBe('#3DD68C');
    expect(isGreen(light.credit!)).toBe(true);
    expect(isGreen(dark.credit!)).toBe(true);
  });

  it('success carries its own foreground legibly, since it is used as a solid fill', () => {
    // "Copied!" pills and the resolved-account card fill solid with `success`.
    expect(contrast(light.success!, light.successForeground!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark.success!, dark.successForeground!)).toBeGreaterThanOrEqual(4.5);
  });

  it('the accent pair the confirmation surfaces use passes AA in both themes', () => {
    /*
     * `PurchaseResult` and `ReceiptCard` paint `accentForeground` on `accent` rather than
     * a `${success}18` wash, because with success now coral that alpha is coral on coral.
     * These are the two numbers that decision rests on.
     */
    expect(contrast(light.accentForeground!, light.accent!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark.accentForeground!, dark.accent!)).toBeGreaterThanOrEqual(4.5);
  });

  it('does not reuse primary as the light-mode success ink', () => {
    /*
     * The obvious move, and it fails contrast: #D86552 measures 3.01:1 on the accent
     * surface, under the 4.5:1 floor. The deeper #B44430 gives 4.67:1. Recorded because
     * "just use primary" is what the next person will try.
     */
    expect(light.success).not.toBe(light.primary);
    expect(contrast(light.primary!, light.accent!)).toBeLessThan(4.5);
    expect(contrast(light.success!, light.accent!)).toBeGreaterThanOrEqual(4.5);
  });
});

/* ── The allowlist: where green is allowed to appear ─────────────────────────── */

describe('credit is used only where it means money arriving', () => {
  /**
   * Every surface permitted to use the green token, and what it means there.
   *
   * This list is the rule. Adding a file to it should feel like a decision, because it is
   * one: it is a claim that the colour is reporting a direction of money and not the
   * success of an operation.
   */
  const ALLOWED: Record<string, string> = {
    'components/TransactionItem.tsx': 'credit vs debit in the transaction list',
    'app/card-detail.tsx': 'incoming vs outgoing card activity amounts',
    'app/transaction-detail.tsx': 'incoming vs outgoing on one transaction',
    'app/transactions.tsx': 'the Received and Net summary cards',
    'app/(tabs)/money.tsx': 'the Money-in tile, net change, income categories',
    'app/(tabs)/cards.tsx': 'the Fund quick action',
    'app/add-money.tsx': 'the Instant pill on the funding screen',
    'components/CheckoutSheet.tsx': 'the "You save" pill and discount rows',
    'components/DataBundleSheet.tsx': 'the "Save N%" badge',
  };

  function walk(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === '__tests__' ? [] : walk(full);
      return e.isFile() && /\.tsx?$/.test(e.name) ? [full] : [];
    });
  }

  const users = [...walk(path.join(MOBILE, 'app')), ...walk(path.join(MOBILE, 'components'))]
    .filter((f) => /colors\.credit/.test(code(f)))
    .map((f) => path.relative(MOBILE, f));

  it('finds the money surfaces at all', () => {
    // A rule enforced against zero files passes forever.
    expect(users.length).toBeGreaterThanOrEqual(6);
  });

  it('is used nowhere outside the money surfaces', () => {
    const unexpected = users.filter((f) => !(f in ALLOWED));
    expect(
      unexpected,
      `${unexpected.join(', ')} uses colors.credit. Green means money arrived. If this is ` +
        `reporting that an operation SUCCEEDED, use colors.success — it is brand coral now. ` +
        `If it really is a direction of money, add it to ALLOWED with the reason.`,
    ).toEqual([]);
  });

  it('keeps the transaction list reading direction by colour', () => {
    /*
     * The reason `credit` exists at all. If this ever becomes one colour for both, the
     * split bought nothing and the list got worse.
     */
    const item = code(MOBILE, 'components', 'TransactionItem.tsx');
    expect(item).toMatch(/isCredit \? colors\.credit : colors\.foreground/);
    expect(item).toMatch(/isCredit \? colors\.credit : colors\.destructive/);
  });
});

/* ── The two surfaces in the screenshot ──────────────────────────────────────── */

describe('the confirmation screen and the receipt card are brand coral', () => {
  const result = code(MOBILE, 'components', 'PurchaseResult.tsx');
  const receipt = code(MOBILE, 'components', 'ReceiptCard.tsx');

  it('neither carries a green token or a green hex', () => {
    for (const [label, src] of [['PurchaseResult', result], ['ReceiptCard', receipt]] as const) {
      expect(src, label).not.toContain('colors.credit');
      for (const hex of RETIRED) {
        expect(src.toUpperCase(), `${label} still names ${hex}`).not.toContain(hex);
      }
    }
  });

  it('takes a real token pair, not an alpha wash of the brand hue', () => {
    /*
     * `${colors.success}18` over a coral-tinted card is hue on hue — the defect
     * `dashboardContrast.test.ts` exists to document. Neither surface does that.
     */
    for (const [label, src] of [['PurchaseResult', result], ['ReceiptCard', receipt]] as const) {
      expect(src, label).not.toMatch(/\$\{colors\.success\}/);
      expect(src, label).not.toMatch(/\$\{accent\}18/);
    }
  });

  it('gives the success screen a SOLID brand fill with a white glyph', () => {
    /*
     * The first version of this used `accent` / `accentForeground`, and it was reported as
     * looking poor. It was: in dark mode `accent` is #3B211D, a desaturated brown, so the
     * app's most important moment was a muddy circle with a pale salmon tick — a washed-out
     * green rather than a brand colour. A confirmation is one saturated shape and one
     * high-contrast glyph.
     *
     * Now lives in `SuccessHeader`, which all three payment screens share.
     */
    const header = code(MOBILE, 'components', 'SuccessHeader.tsx');
    expect(header).toMatch(/succeeded \? colors\.primaryFill/);
    expect(header).toMatch(/succeeded \? colors\.primaryForeground/);
    expect(result).toContain('<SuccessHeader');
  });

  it('keeps the receipt pill tinted, so it does not compete with the amount above it', () => {
    /*
     * Deliberately NOT the solid fill used on the screen above. The pill sits directly
     * under the figure it annotates; a saturated block there reads as loud as the amount,
     * and a status is a label on a fact rather than the fact.
     */
    expect(receipt).toContain('colors.accent');
    expect(receipt).toContain('colors.accentForeground');
  });

  it('gives the status pill an edge so it reads as a badge on a tinted card', () => {
    const at = receipt.indexOf('status: {');
    expect(at).toBeGreaterThan(-1);
    expect(receipt.slice(at, receipt.indexOf('}', at))).toContain('borderWidth');
  });

  it('leaves the receipt amount neutral', () => {
    /*
     * Deliberately unchanged. The amount is `colors.foreground` and the sign carries the
     * direction; colouring it would introduce a third amount-colour convention alongside
     * the transaction list's.
     */
    expect(receipt).toMatch(/styles\.amount, \{ color: colors\.foreground \}/);
  });
});

/* ── The Done button has to be reachable ─────────────────────────────────────── */

describe('a finished payment always has a way out of the screen', () => {
  /*
   * The other half of the report. `PurchaseResult` was a fixed View with `flex: 1`, no
   * scroll container and no bottom padding at all. Once the receipt card was added the
   * content ran past the viewport — roughly 800dp on a 780dp device — and the Done
   * button, being the last child, was the first thing lost. The customer completed a
   * payment and had no way forward but the system back gesture.
   *
   * `UnconfirmedDebit` had the identical shape and is worse: it is shown when a debit's
   * outcome is UNKNOWN, and the control at risk is the only route to finding out whether
   * the money moved.
   */
  const FULL_SCREEN_COMPONENTS = ['PurchaseResult.tsx', 'UnconfirmedDebit.tsx'] as const;

  describe.each(FULL_SCREEN_COMPONENTS)('%s', (name) => {
    const src = code(MOBILE, 'components', name);

    it('scrolls, so content taller than the viewport is reachable', () => {
      expect(src).toContain('<ScrollView');
      expect(src).not.toMatch(/wrap: \{ flex: 1, alignItems/);
    });

    it('takes its bottom clearance from the device, with a floor', () => {
      expect(src).toMatch(/paddingBottom:\s*Math\.max\(insets\.bottom,\s*\d+\)\s*\+\s*\d+/);
    });

    it('reserves no three-figure bottom padding', () => {
      // A constant cannot be checked against the device it is meant to describe.
      expect([...src.matchAll(/paddingBottom:\s*(\d{3,})/g)].map((m) => m[1])).toEqual([]);
    });

    it('lets short content fill the height instead of clustering at the top', () => {
      // The pending outcome renders no receipt, and without flexGrow it sat in a band
      // under the header with empty background below.
      const at = src.indexOf('content: {');
      expect(at, 'should declare a `content` style').toBeGreaterThan(-1);
      expect(src.slice(at, src.indexOf('}', at) + 1)).toContain('flexGrow: 1');
    });

    it('still ends in an action', () => {
      expect(src).toMatch(/<Button/);
    });
  });
});

/* ── One transaction, one document ───────────────────────────────────────────── */

describe('both clients export the same receipt', () => {
  /*
   * The card on screen and the exported document are described by the same `ReceiptData`,
   * but the PDF/HTML palettes are separate constants in two packages — so retinting the
   * screen alone would have left a receipt looking green when shared and coral when read.
   * These two have to agree, and nothing but a test says so.
   */
  function documentSuccess(file: string): string {
    const src = code(file);
    const m = src.match(/success:\s*"(#[0-9A-Fa-f]{6})"/);
    expect(m, `no success colour in ${file}`).toBeTruthy();
    return m![1]!.toUpperCase();
  }

  const mobileDoc = documentSuccess(path.join(MOBILE, 'lib', 'receipt.ts'));
  const webDoc = documentSuccess(path.join(WEB, 'src', 'features', 'receipts', 'receiptDocument.ts'));

  it('agree on the completed colour', () => {
    expect(mobileDoc).toBe(webDoc);
  });

  it('and it is coral, not the green either of them used to use', () => {
    expect(isWarm(mobileDoc)).toBe(true);
    expect(RETIRED).not.toContain(mobileDoc);
  });

  it('stays legible on white paper', () => {
    // A receipt is printed and photocopied. 4.5:1 is the floor for the status word.
    expect(contrast(mobileDoc, '#FFFFFF')).toBeGreaterThanOrEqual(4.5);
  });
});
