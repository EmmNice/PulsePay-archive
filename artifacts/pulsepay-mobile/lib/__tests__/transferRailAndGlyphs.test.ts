/**
 * Two defects from one round of screenshots, and both were invisible to the suite.
 *
 * ── 1. PULSEPAY WALLETS OFFERED ON THE BANK-TRANSFER FORM ────────────────────────
 *
 * The Bank Transfer screen's RECENT strip showed two PulsePay wallets, badged "PULS" in
 * PulsePay coral. The badge is derived from the row's own bank name, so the screen was
 * labelling them internal while offering them on a form that can only reach other banks —
 * and tapping one filled the form with `bankCode: "pulsepay"`, which no NIP rail accepts.
 *
 * Three things had to be true at once for this to ship, and each is worth a test:
 *
 *   a. the strip did not filter by rail at all (an inline `useMemo` in the screen, so no
 *      pure-helper suite could see it);
 *   b. `matchBeneficiaries` DID try to filter, with `if (!b.recipientBankCode) continue`,
 *      which tests for an EMPTY bank code that the server never writes;
 *   c. its unit test used `recipientBankCode: ''` — so it verified the filter against a
 *      shape that cannot occur and never against the one that does.
 *
 *   d. and the recipients had nowhere else to go: `send-internal.tsx` had no recents list,
 *      which is why they surfaced on the wrong screen rather than simply being absent.
 *
 * ── 2. THE NAIRA SIGN WAS RENDERING AS A STRIKETHROUGH ───────────────────────────
 *
 * Amounts appeared struck through — "-₦97.00" with a bar across it — on the receipt card,
 * the amount field and the portfolio figure. Not a `textDecorationLine`: there is none
 * anywhere near those styles.
 *
 * `Outfit` has no glyph for U+20A6. Every large amount in the app was set in
 * `Outfit_700Bold`, so Android fell back for that one character and drew the substitute
 * across the run. `PlusJakartaSans` and `Inter` both carry it, which is also why the
 * statement PDF (Inter) was unaffected and why small print set in Plus Jakarta Sans
 * looked fine on the very same screen — a controlled comparison sitting in the screenshot.
 *
 * The check below opens the actual font binaries. A convention in a comment would not have
 * caught this, because nobody would think to look.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

import { isInternalBeneficiary, matchBeneficiaries, recentBeneficiaries, type Beneficiary } from '../transferLogic';

const MOBILE = path.resolve(__dirname, '..', '..');

/*
 * `createRequire` rather than an import: fontkit ships no type declarations, so a bare
 * `import` fails the typecheck gate, and it has no default export either. This is the same
 * approach `quickActionLabels.test.ts` already uses to measure a font.
 */
const nodeRequire = createRequire(import.meta.url);
const fontkit = nodeRequire('fontkit');

/**
 * The shipped .ttf for a font family, resolved through the package graph.
 *
 * `require.resolve` rather than a hardcoded path into `node_modules/.pnpm`, so this follows
 * a font upgrade instead of quietly testing a file that is no longer the one bundled.
 */
function openFamily(family: string): any {
  const [name, weight] = family.split('_');
  const pkg = name!.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
  return fontkit.openSync(
    nodeRequire.resolve(`@expo-google-fonts/${pkg}/${weight}/${family}.ttf`),
  );
}

/** Comments stripped: the docblocks below quote the broken code they replaced. */
function code(...rel: string[]): string {
  return fs
    .readFileSync(path.join(MOBILE, ...rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

/* ── 1a. The classifier, against every shape the server writes ────────────────── */

describe('isInternalBeneficiary: one definition, all three spellings', () => {
  const internal: Beneficiary[] = [
    // What the internal transfer route writes.
    { recipientAccountNumber: '1100090640', recipientAccountName: 'Xally', recipientBankCode: 'pulsepay', recipientBankName: 'PulsePay', transferType: 'internal' },
    // The schema default, for rows written before `transferType` existed.
    { recipientAccountNumber: '1003000691', recipientAccountName: 'Xally', recipientBankCode: 'internal', recipientBankName: 'PulsePay' },
    // transferType alone, with a bank code that says nothing.
    { recipientAccountNumber: '1234567890', recipientAccountName: 'Ada', recipientBankCode: '', recipientBankName: 'PulsePay', transferType: 'internal' },
    // Casing and whitespace, because these are free-text columns.
    { recipientAccountNumber: '2222222222', recipientAccountName: 'Ada', recipientBankCode: ' PulsePay ', recipientBankName: 'PulsePay' },
    { recipientAccountNumber: '3333333333', recipientAccountName: 'Ada', recipientBankCode: 'x', recipientBankName: 'PulsePay', transferType: 'INTERNAL' },
  ];

  const external: Beneficiary[] = [
    { recipientAccountNumber: '0123456789', recipientAccountName: 'Ada Obi', recipientBankCode: '000013', recipientBankName: 'GTB', transferType: 'external' },
    { recipientAccountNumber: '0129999999', recipientAccountName: 'Bola', recipientBankCode: '000015', recipientBankName: 'Zenith' },
    // The external route's fallback when no code was supplied.
    { recipientAccountNumber: '0127777777', recipientAccountName: 'Chidi', recipientBankCode: 'external', recipientBankName: 'Access', transferType: 'external' },
  ];

  it.each(internal.map((b, i) => [i, b] as const))('classifies internal row %i', (_i, b) => {
    expect(isInternalBeneficiary(b)).toBe(true);
  });

  it.each(external.map((b, i) => [i, b] as const))('classifies external row %i', (_i, b) => {
    expect(isInternalBeneficiary(b)).toBe(false);
  });

  it('does not use the account-number prefix', () => {
    /*
     * PulsePay's own accounts are 9PSB-issued and start 1100, which is a tempting
     * heuristic and wrong twice: one of the reported rows was 1003•••691 and IS internal,
     * and another bank's NUBAN beginning 1100 would be misrouted into a wallet transfer
     * that fails.
     */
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
    // The old filter. An internal row from the live server has a truthy bank code, so
    // this predicate returns false for it — which is how they all got through.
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

/* ── 1b/1c. The two screens send each rail to the right place ─────────────────── */

describe('the Bank Transfer screen offers other banks only', () => {
  const src = code('app', 'send-external.tsx');

  it('filters its recents strip through the shared classifier', () => {
    const at = src.indexOf('const recentRecipients');
    expect(at).toBeGreaterThan(-1);
    const memo = src.slice(at, src.indexOf('}, [beneficiariesQ.data]);', at));
    expect(memo).toContain('isInternalBeneficiary(b)');
  });

  it('does not re-implement the rail test locally', () => {
    // Four inline copies of "is this internal" is how they came to disagree.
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
    // So "who did I pay last" and the dedupe rule stay defined once.
    expect(src).toContain('recentBeneficiaries(');
  });

  it('filters BEFORE the cap, not after', () => {
    /*
     * `recentBeneficiaries` caps its output. Filtering afterwards lets external rows fill
     * the cap and return an empty strip on a customer who does have PulsePay contacts.
     */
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
    // Filter-then-cap finds it; cap-then-filter would not.
    expect(recentBeneficiaries([...wallets, mine].filter(isInternalBeneficiary), 8)).toHaveLength(1);
    expect(recentBeneficiaries([...wallets, mine], 6).filter(isInternalBeneficiary)).toHaveLength(0);
  });

  it('prefills the number and lets the screen resolve the name itself', () => {
    /*
     * The saved name is not trusted — an account can be closed or reassigned — so the chip
     * sets the identifier and the existing debounced lookup confirms who it is.
     */
    expect(src).toMatch(/setIdentifier\(b\.recipientAccountNumber\)/);
    expect(src).toMatch(/setRecipient\(null\)/);
  });
});

describe('the hub still shows both rails, routed correctly', () => {
  it('was not "fixed" by narrowing the shared helper', () => {
    /*
     * `recentBeneficiaries` deliberately includes internal rows: the Send-money hub shows
     * everyone and routes each chip with `beneficiaryDestination`. The exclusion belongs to
     * the external SCREEN, not to the helper — narrowing the helper would have emptied the
     * hub instead.
     */
    const mixed: Beneficiary[] = [
      { recipientAccountNumber: '1100090640', recipientAccountName: 'Xally', recipientBankCode: 'pulsepay', recipientBankName: 'PulsePay', transferType: 'internal' },
      { recipientAccountNumber: '0123456789', recipientAccountName: 'Ada Obi', recipientBankCode: '000013', recipientBankName: 'GTB' },
    ];
    expect(recentBeneficiaries(mixed)).toHaveLength(2);
  });
});

/* ── 2. Money is never set in a font without a naira glyph ────────────────────── */

const NAIRA = 0x20a6;

describe('the fonts themselves', () => {
  it('Outfit has no naira sign — the fact this whole rule rests on', () => {
    /*
     * Asserted rather than assumed. If a future Outfit release adds the glyph this fails,
     * and whoever sees it can relax the rule deliberately instead of discovering years
     * later that the constraint was obsolete.
     */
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
  /** Every .tsx under app/ and components/, tests excluded. */
  function walk(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === '__tests__' ? [] : walk(full);
      return e.isFile() && e.name.endsWith('.tsx') ? [full] : [];
    });
  }

  const MONEY_RENDER = /formatNaira|formatCardAmount|formatMoney|\u20A6/;
  /** Families with no U+20A6, verified above. Add to this only with a font check. */
  const WITHOUT_NAIRA = /^Outfit_/;

  const offenders: string[] = [];
  const inspected: string[] = [];

  for (const file of [...walk(path.join(MOBILE, 'app')), ...walk(path.join(MOBILE, 'components'))]) {
    const src = fs.readFileSync(file, 'utf8');
    /*
     * A style is "money" if the element it is applied to renders a naira amount. Keyed on
     * the USE SITE rather than on the style's name, because the name is a guess:
     * `summaryValue` and `fxReceive` both print naira and neither contains a money word.
     */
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
    // A sweep that inspects nothing passes forever.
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
