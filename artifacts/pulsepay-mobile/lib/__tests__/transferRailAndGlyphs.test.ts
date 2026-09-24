import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

import { isInternalBeneficiary, matchBeneficiaries, recentBeneficiaries, type Beneficiary } from '../transferLogic';

const MOBILE = path.resolve(__dirname, '..', '..');

const nodeRequire = createRequire(import.meta.url);
const fontkit = nodeRequire('fontkit');

function openFamily(family: string): any {
  const [name, weight] = family.split('_');
  const pkg = name!.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
  return fontkit.openSync(
    nodeRequire.resolve(`@expo-google-fonts/${pkg}/${weight}/${family}.ttf`),
  );
}

function code(...rel: string[]): string {
  return fs
    .readFileSync(path.join(MOBILE, ...rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

describe('isInternalBeneficiary: one definition, all three spellings', () => {
  const internal: Beneficiary[] = [
    { recipientAccountNumber: '1100090640', recipientAccountName: 'Xally', recipientBankCode: 'pulsepay', recipientBankName: 'PulsePay', transferType: 'internal' },
    { recipientAccountNumber: '1003000691', recipientAccountName: 'Xally', recipientBankCode: 'internal', recipientBankName: 'PulsePay' },
    { recipientAccountNumber: '1234567890', recipientAccountName: 'Ada', recipientBankCode: '', recipientBankName: 'PulsePay', transferType: 'internal' },
    { recipientAccountNumber: '2222222222', recipientAccountName: 'Ada', recipientBankCode: ' PulsePay ', recipientBankName: 'PulsePay' },
    { recipientAccountNumber: '3333333333', recipientAccountName: 'Ada', recipientBankCode: 'x', recipientBankName: 'PulsePay', transferType: 'INTERNAL' },
  ];

  const external: Beneficiary[] = [
    { recipientAccountNumber: '0123456789', recipientAccountName: 'Ada Obi', recipientBankCode: '000013', recipientBankName: 'GTB', transferType: 'external' },
    { recipientAccountNumber: '0129999999', recipientAccountName: 'Bola', recipientBankCode: '000015', recipientBankName: 'Zenith' },
    { recipientAccountNumber: '0127777777', recipientAccountName: 'Chidi', recipientBankCode: 'external', recipientBankName: 'Access', transferType: 'external' },
  ];

  it.each(internal.map((b, i) => [i, b] as const))('classifies internal row %i', (_i, b) => {
    expect(isInternalBeneficiary(b)).toBe(true);
  });

  it.each(external.map((b, i) => [i, b] as const))('classifies external row %i', (_i, b) => {
    expect(isInternalBeneficiary(b)).toBe(false);
  });

  it('does not use the account-number prefix', () => {
    expect(
      isInternalBeneficiary({
        recipientAccountNumber: '1100111111',
        recipientAccountName: 'Not ours',
        recipientBankCode: '000013',
        recipientBankName: 'GTB',
        transferType: 'external',
      }),
    ).toBe(false);
  });

  it('rejects the empty-bank-code test that used to stand in for this', () => {
    const live: Beneficiary = {
      recipientAccountNumber: '1100090640',
      recipientAccountName: 'Xally',
      recipientBankCode: 'pulsepay',
      recipientBankName: 'PulsePay',
      transferType: 'internal',
    };
    expect(Boolean(live.recipientBankCode)).toBe(true);
    expect(isInternalBeneficiary(live)).toBe(true);
  });
});

describe('the Bank Transfer screen offers other banks only', () => {
  const src = code('app', 'send-external.tsx');

  it('filters its recents strip through the shared classifier', () => {
    const at = src.indexOf('const recentRecipients');
    expect(at).toBeGreaterThan(-1);
    const memo = src.slice(at, src.indexOf('}, [beneficiariesQ.data]);', at));
    expect(memo).toContain('isInternalBeneficiary(b)');
  });

  it('does not re-implement the rail test locally', () => {
    expect(src).not.toMatch(/transferType\s*\?\?\s*""\s*\)\s*\.toLowerCase\(\)\s*===\s*['"]internal/);
  });

  it('still filters the typeahead, and by the classifier', () => {
    const logic = code('lib', 'transferLogic.ts');
    const at = logic.indexOf('export function matchBeneficiaries');
    const body = logic.slice(at, logic.indexOf('\n}', at));
    expect(body).toContain('isInternalBeneficiary(b)');
  });

  it('excludes internal rows from the typeahead in practice', () => {
    const mixed: Beneficiary[] = [
      { recipientAccountNumber: '0123456789', recipientAccountName: 'Ada Obi', recipientBankCode: '000013', recipientBankName: 'GTB' },
      { recipientAccountNumber: '0123400000', recipientAccountName: 'Xally', recipientBankCode: 'pulsepay', recipientBankName: 'PulsePay', transferType: 'internal' },
    ];
    const out = matchBeneficiaries(mixed, '0123');
    expect(out).toHaveLength(1);
    expect(out[0]!.recipientAccountName).toBe('Ada Obi');
  });
});

describe('the PulsePay-to-PulsePay screen is where the wallets appear', () => {
  const src = code('app', 'send-internal.tsx');

  it('fetches the beneficiaries it never used to', () => {
    expect(src).toContain("'/api/transfers/beneficiaries'");
  });

  it('shows internal recipients only', () => {
    expect(src).toContain('.filter(isInternalBeneficiary)');
  });

  it('uses the shared ordering helper rather than its own loop', () => {
    expect(src).toContain('recentBeneficiaries(');
  });

  it('filters BEFORE the cap, not after', () => {
    expect(src).toMatch(/recentBeneficiaries\(\(beneficiariesQ\.data \?\? \[\]\)\.filter\(isInternalBeneficiary\)/);

    const wallets = Array.from({ length: 6 }, (_, i) => ({
      recipientAccountNumber: `900000000${i}`,
      recipientAccountName: `Bank Person ${i}`,
      recipientBankCode: '000013',
      recipientBankName: 'GTB',
    }));
    const mine: Beneficiary = {
      recipientAccountNumber: '1100090640',
      recipientAccountName: 'Xally',
      recipientBankCode: 'pulsepay',
      recipientBankName: 'PulsePay',
      transferType: 'internal',
    };
    expect(recentBeneficiaries([...wallets, mine].filter(isInternalBeneficiary), 8)).toHaveLength(1);
    expect(recentBeneficiaries([...wallets, mine], 6).filter(isInternalBeneficiary)).toHaveLength(0);
  });

  it('prefills the number and lets the screen resolve the name itself', () => {
    expect(src).toMatch(/setIdentifier\(b\.recipientAccountNumber\)/);
    expect(src).toMatch(/setRecipient\(null\)/);
  });
});

describe('the hub still shows both rails, routed correctly', () => {
  it('was not "fixed" by narrowing the shared helper', () => {
    const mixed: Beneficiary[] = [
      { recipientAccountNumber: '1100090640', recipientAccountName: 'Xally', recipientBankCode: 'pulsepay', recipientBankName: 'PulsePay', transferType: 'internal' },
      { recipientAccountNumber: '0123456789', recipientAccountName: 'Ada Obi', recipientBankCode: '000013', recipientBankName: 'GTB' },
    ];
    expect(recentBeneficiaries(mixed)).toHaveLength(2);
  });
});

const NAIRA = 0x20a6;

describe('the fonts themselves', () => {
  it('Outfit has no naira sign — the fact this whole rule rests on', () => {
    expect(openFamily('Outfit_700Bold').hasGlyphForCodePoint(NAIRA)).toBe(false);
    expect(openFamily('Outfit_600SemiBold').hasGlyphForCodePoint(NAIRA)).toBe(false);
  });

  it('Plus Jakarta Sans has one', () => {
    for (const family of ['PlusJakartaSans_700Bold', 'PlusJakartaSans_600SemiBold']) {
      expect(openFamily(family).hasGlyphForCodePoint(NAIRA), family).toBe(true);
    }
  });
});

describe('no style that renders money uses a font missing the naira glyph', () => {
  function walk(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === '__tests__' ? [] : walk(full);
      return e.isFile() && e.name.endsWith('.tsx') ? [full] : [];
    });
  }

  const MONEY_RENDER = /formatNaira|formatCardAmount|formatMoney|\u20A6/;
  const WITHOUT_NAIRA = /^Outfit_/;

  const offenders: string[] = [];
  const inspected: string[] = [];

  for (const file of [...walk(path.join(MOBILE, 'app')), ...walk(path.join(MOBILE, 'components'))]) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/styles\.(\w+)/g)) {
      const after = src.slice(m.index! + m[0].length, m.index! + m[0].length + 300);
      const gt = after.indexOf('>');
      const cut = gt > -1 ? after.indexOf('<', gt) : -1;
      if (!MONEY_RENDER.test(cut > 0 ? after.slice(0, cut) : after)) continue;

      const decl = new RegExp(`\\b${m[1]}:\\s*\\{[^{}]*?fontFamily:\\s*'([\\w_]+)'`, 's').exec(src);
      if (!decl) continue;
      const label = `${path.relative(MOBILE, file)}:${m[1]} (${decl[1]})`;
      inspected.push(label);
      if (WITHOUT_NAIRA.test(decl[1]!)) offenders.push(label);
    }
  }

  it('found money styles to check at all', () => {
    expect(inspected.length).toBeGreaterThan(15);
  });

  it('none of them is set in a font without the glyph', () => {
    expect(
      [...new Set(offenders)],
      `these styles print a naira amount in a font that has no naira glyph, so Android ` +
        `substitutes it and draws a bar across the amount — which is what "the amount looks ` +
        `crossed out" was. Use a PlusJakartaSans weight instead.`,
    ).toEqual([]);
  });
});
