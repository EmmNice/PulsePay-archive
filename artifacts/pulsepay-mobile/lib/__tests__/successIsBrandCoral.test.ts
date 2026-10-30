import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MOBILE = path.resolve(__dirname, '..', '..');
const WEB = path.resolve(MOBILE, '..', 'pulsepay-web');

function code(...rel: string[]): string {
  return fs
    .readFileSync(path.join(...rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const palette = code(MOBILE, 'constants', 'colors.ts');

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

function isWarm(hex: string): boolean {
  const [r, g, b] = rgb(hex) as [number, number, number];
  return r > g && r > b;
}

function isGreen(hex: string): boolean {
  const [r, g, b] = rgb(hex) as [number, number, number];
  return g > r && g > b;
}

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
    expect(light.credit).toBe('#187A4E');
    expect(dark.credit).toBe('#3DD68C');
    expect(isGreen(light.credit!)).toBe(true);
    expect(isGreen(dark.credit!)).toBe(true);
  });

  it('success carries its own foreground legibly, since it is used as a solid fill', () => {
    expect(contrast(light.success!, light.successForeground!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark.success!, dark.successForeground!)).toBeGreaterThanOrEqual(4.5);
  });

  it('the accent pair the confirmation surfaces use passes AA in both themes', () => {
    expect(contrast(light.accentForeground!, light.accent!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark.accentForeground!, dark.accent!)).toBeGreaterThanOrEqual(4.5);
  });

  it('does not reuse primary as the light-mode success ink', () => {
    expect(light.success).not.toBe(light.primary);
    expect(contrast(light.primary!, light.accent!)).toBeLessThan(4.5);
    expect(contrast(light.success!, light.accent!)).toBeGreaterThanOrEqual(4.5);
  });
});

describe('credit is used only where it means money arriving', () => {
  const ALLOWED: Record<string, string> = {
    'components/TransactionItem.tsx': 'credit vs debit in the transaction list',
    'components/CardActivity.tsx': 'money in on a card transaction row',
    'components/CardOperationIcon.tsx': 'a top-up or refund arriving on a card',
    'app/money-manager/index.tsx': 'the Money in figure for the month',
    'app/money-manager/analytics.tsx': 'money in, positive net, and incoming rows in the drill-down',
    'components/moneyManager/Charts.tsx': 'the money-in bars',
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
    const item = code(MOBILE, 'components', 'TransactionItem.tsx');
    expect(item).toMatch(/isCredit \? colors\.credit : colors\.foreground/);
    expect(item).toMatch(/isCredit \? colors\.credit : colors\.destructive/);
  });
});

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
    for (const [label, src] of [['PurchaseResult', result], ['ReceiptCard', receipt]] as const) {
      expect(src, label).not.toMatch(/\$\{colors\.success\}/);
      expect(src, label).not.toMatch(/\$\{accent\}18/);
    }
  });

  it('gives the success screen a SOLID brand fill with a white glyph', () => {
    const header = code(MOBILE, 'components', 'SuccessHeader.tsx');
    expect(header).toMatch(/succeeded \? colors\.primaryFill/);
    expect(header).toMatch(/succeeded \? colors\.primaryForeground/);
    expect(result).toContain('<SuccessHeader');
  });

  it('keeps the receipt pill tinted, so it does not compete with the amount above it', () => {
    expect(receipt).toContain('colors.accent');
    expect(receipt).toContain('colors.accentForeground');
  });

  it('gives the status pill an edge so it reads as a badge on a tinted card', () => {
    const at = receipt.indexOf('status: {');
    expect(at).toBeGreaterThan(-1);
    expect(receipt.slice(at, receipt.indexOf('}', at))).toContain('borderWidth');
  });

  it('leaves the receipt amount neutral', () => {
    expect(receipt).toMatch(/styles\.amount, \{ color: colors\.foreground \}/);
  });
});

describe('a finished payment always has a way out of the screen', () => {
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
      expect([...src.matchAll(/paddingBottom:\s*(\d{3,})/g)].map((m) => m[1])).toEqual([]);
    });

    it('lets short content fill the height instead of clustering at the top', () => {
      const at = src.indexOf('content: {');
      expect(at, 'should declare a `content` style').toBeGreaterThan(-1);
      expect(src.slice(at, src.indexOf('}', at) + 1)).toContain('flexGrow: 1');
    });

    it('still ends in an action', () => {
      expect(src).toMatch(/<Button/);
    });
  });
});

describe('both clients export the same receipt', () => {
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
    expect(contrast(mobileDoc, '#FFFFFF')).toBeGreaterThanOrEqual(4.5);
  });
});
