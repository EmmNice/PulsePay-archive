import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { createRequire } from 'node:module';

import { buildTransactionReceipt, buildTransferReceipt, receiptShowsSender } from '../receiptFromTransaction';
import { groupReferenceForDisplay } from '../receipt';
import { buildReceiptHtml, shortReference } from '../receipt';

const MOBILE = path.resolve(__dirname, '..', '..');

function code(...rel: string[]): string {
  return fs
    .readFileSync(path.join(MOBILE, ...rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const owner = { accountName: 'Godson Chukwuemeka', accountNumber: '1100090640' };

const airtime = {
  id: 1,
  amount: '97.00',
  type: 'airtime',
  status: 'completed',
  direction: 'DEBIT',
  note: 'MTN airtime for 08011111111',
  walletTransactionReference: 'd627af1a-8b43-402c-a359-ef035dc23b22',
  availableBalanceAfter: '2490.00',
  createdAt: '2026-09-08T04:28:00.000Z',
};

const bankTransfer = {
  id: 2,
  amount: '5000.00',
  type: 'bank_transfer',
  status: 'completed',
  direction: 'DEBIT',
  counterpartyBank: 'Guaranty Trust Bank',
  counterpartyAccountNumber: '0123456789',
  walletTransactionReference: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  availableBalanceAfter: '14000.00',
  createdAt: '2026-09-08T04:28:00.000Z',
};

describe('no receipt carries the wallet balance', () => {
  it('is not a field on ReceiptData at all', () => {
    expect(code('lib', 'receipt.ts')).not.toMatch(/balanceAfter\??:/);
  });

  it('is not built, even from a row that records one', () => {
    for (const tx of [airtime, bankTransfer]) {
      const built = buildTransactionReceipt(tx as never, owner) as unknown as Record<string, unknown>;
      expect('balanceAfter' in built).toBe(false);
      expect(JSON.stringify(built)).not.toContain('2,490.00');
      expect(JSON.stringify(built)).not.toContain('14,000.00');
    }
  });

  it('is not rendered by the on-screen card', () => {
    const card = code('components', 'ReceiptCard.tsx');
    expect(card).not.toContain('balanceAfter');
    expect(card).not.toContain('Balance after');
  });

  it('is not rendered by the exported document — the surface that gets forwarded', () => {
    const html = buildReceiptHtml(buildTransactionReceipt(airtime as never, owner));
    expect(html).not.toContain('Balance after');
    expect(html).not.toContain('2,490.00');
    expect(code('lib', 'receipt.ts')).not.toMatch(/\.balance \{/);
  });
});

describe("the sender's name appears on bank transfers and nowhere else", () => {
  it('is absent from an airtime receipt', () => {
    expect(buildTransactionReceipt(airtime as never, owner).accountName).toBeNull();
  });

  it('is present on a bank transfer, which is proof of who paid', () => {
    expect(buildTransactionReceipt(bankTransfer as never, owner).accountName).toBe(owner.accountName);
  });

  it('is absent on an INBOUND credit, where the label was actively wrong', () => {
    const inbound = { ...bankTransfer, direction: 'CREDIT', type: 'funding' };
    expect(buildTransactionReceipt(inbound as never, owner).accountName).toBeNull();
  });

  it('is present on a PulsePay-to-PulsePay transfer too', () => {
    const internal = buildTransferReceipt(
      { type: 'PulsePay Transfer', destination: 'PulsePay Wallet', amount: 1000, recipient: 'Ada Obi' },
      owner,
    );
    expect(internal.accountName).toBe(owner.accountName);
  });

  it('is present on a transfer to another bank', () => {
    const external = buildTransferReceipt(
      { type: 'Bank Transfer', destination: 'Guaranty Trust Bank', amount: 5000, recipient: 'Ada Obi' },
      owner,
    );
    expect(external.accountName).toBe(owner.accountName);
  });

  it('is present on an internal transfer read back from history', () => {
    const fromHistory = { ...bankTransfer, type: 'transfer_out', counterpartyBank: null };
    expect(buildTransactionReceipt(fromHistory as never, owner).accountName).toBe(owner.accountName);
  });
});

describe('receiptShowsSender: every transfer, no bill, outbound only', () => {
  it('says yes to both rails, in either spelling', () => {
    for (const type of ['transfer_out', 'bank_transfer', 'Bank Transfer', 'PulsePay Transfer']) {
      expect(receiptShowsSender(type, true), type).toBe(true);
    }
  });

  it('says no to every bill type', () => {
    for (const type of ['airtime', 'data', 'electricity', 'cable', 'card_funding', 'subscription']) {
      expect(receiptShowsSender(type, false), type).toBe(false);
      expect(receiptShowsSender(type, true), type).toBe(false);
    }
  });

  it('says no on money arriving, whatever the type', () => {
    expect(receiptShowsSender('transfer_in', false)).toBe(false);
    expect(receiptShowsSender('bank_transfer', false)).toBe(false);
  });

  it('says no when it has nothing to go on', () => {
    expect(receiptShowsSender(null, true)).toBe(false);
    expect(receiptShowsSender('', true)).toBe(false);
  });
});

describe('the receipt card does not push the Done button off the screen', () => {
  const card = code('components', 'ReceiptCard.tsx');

  it('does not repeat the success tick the screen already shows', () => {
    expect(card).not.toMatch(/styles\.icon/);
    expect(card).not.toMatch(/icon: \{/);
  });

  it('still states the status, in words', () => {
    expect(card).toContain('data.statusLabel');
  });

  it('leads with the amount', () => {
    const amountAt = card.indexOf('styles.amount');
    const statusAt = card.indexOf('styles.status');
    expect(amountAt).toBeGreaterThan(-1);
    expect(amountAt).toBeLessThan(statusAt);
  });

  it('is bounded in the rows it can carry', () => {
    const built = buildTransactionReceipt(bankTransfer as never, owner);
    expect(built.rows.length).toBeLessThanOrEqual(6);
  });

  it('reserves less vertical padding than it used to', () => {
    const at = card.indexOf('card: {');
    const block = card.slice(at, card.indexOf('},', at));
    expect(block).toMatch(/paddingTop:\s*16/);
    expect(block).toMatch(/gap:\s*4/);
    expect(block).not.toMatch(/padding:\s*20/);
  });
});

describe('the success disc is a solid brand fill, defined once', () => {
  const header = code('components', 'SuccessHeader.tsx');

  it('fills with the brand coral and puts a white glyph on it', () => {
    expect(header).toMatch(/succeeded \? colors\.primaryFill/);
    expect(header).toMatch(/succeeded \? colors\.primaryForeground/);
  });

  it('leaves the pending tone tinted, so it does not read as an announcement', () => {
    expect(header).toMatch(/\$\{colors\.warning\}18/);
  });

  it('is what all three payment screens use', () => {
    for (const file of [
      ['components', 'PurchaseResult.tsx'],
      ['app', 'send-internal.tsx'],
      ['app', 'send-external.tsx'],
    ] as const) {
      const src = code(...file);
      expect(src, file.join('/')).toContain('<SuccessHeader');
      expect(src, file.join('/')).not.toMatch(/successIcon|styles\.icon\b/);
    }
  });

  it('draws the heading on the receipt path too, not only on the fallback', () => {
    for (const file of [['app', 'send-internal.tsx'], ['app', 'send-external.tsx']] as const) {
      const src = code(...file);
      const header = src.indexOf('<SuccessHeader');
      const branch = src.indexOf('transferReceipt ? (');
      expect(header, file.join('/')).toBeGreaterThan(-1);
      expect(branch, file.join('/')).toBeGreaterThan(-1);
      expect(header, `${file.join('/')}: the header must precede the receipt branch`).toBeLessThan(branch);
    }
  });
});

describe('the amount does not look struck through', () => {
  const card = code('components', 'ReceiptCard.tsx');

  const nodeRequire = createRequire(import.meta.url);
  const fontkit = nodeRequire('fontkit');
  const font = fontkit.openSync(
    nodeRequire.resolve('@expo-google-fonts/plus-jakarta-sans/700Bold/PlusJakartaSans_700Bold.ttf'),
  );
  const glyph = (s: string) => font.glyphsForString(s)[0];
  const SIZE = 30;
  const toPx = (units: number) => (units / font.unitsPerEm) * SIZE;

  it('is a collision, not a text decoration — the measurement that proves it', () => {
    const minus = glyph('-');
    const naira = glyph('\u20A6');

    expect(minus.bbox.minY).toBeGreaterThan(naira.bbox.minY);
    expect(minus.bbox.maxY).toBeLessThan(naira.bbox.maxY);

    const gap = toPx(minus.advanceWidth - minus.bbox.maxX + naira.bbox.minX);
    expect(gap).toBeLessThan(4);
  });

  it('never sets the sign and the amount as one string', () => {
    expect(card).not.toMatch(/\{data\.incoming \? '' : '-'\}\s*\{data\.amount\}/);
  });

  it('gives the sign its own element and real clearance', () => {
    expect(card).toContain('styles.amountSign');
    const at = card.indexOf('amountSign: {');
    expect(at).toBeGreaterThan(-1);
    const block = card.slice(at, card.indexOf('}', at));
    const margin = Number(/marginRight:\s*(\d+(?:\.\d+)?)/.exec(block)?.[1]);
    expect(margin).toBeGreaterThanOrEqual(5);
  });

  it('keeps the negative tracking off the sign', () => {
    const at = card.indexOf('amountSign: {');
    expect(card.slice(at, card.indexOf('}', at))).not.toContain('letterSpacing');
    const amountAt = card.indexOf('amount: {');
    // The app now sets all text with standard tracking, the amount included.
    expect(card.slice(amountAt, card.indexOf('}', amountAt))).not.toMatch(/letterSpacing: -/);
  });

  it('stays on one line', () => {
    const at = card.indexOf('amountRow: {');
    const block = card.slice(at, card.indexOf('}', at));
    expect(block).toContain("flexDirection: 'row'");
    expect(block).toContain("alignItems: 'baseline'");
  });

  it('shows no sign at all on money arriving', () => {
    expect(card).toMatch(/data\.incoming \? null :/);
  });
});

describe('shortReference', () => {
  it('takes the first group of a UUID, uppercased', () => {
    expect(shortReference('7cd47593-f981-48e3-a4dd-97bd944a20f5')).toBe('7CD47593');
    expect(shortReference('D627AF1A-8B43-402C-A359-EF035DC23B22')).toBe('D627AF1A');
  });

  it('leaves a short provider reference alone', () => {
    expect(shortReference('PP-XFER-1234')).toBe('PP-XFER-1234');
    expect(shortReference('9PA000000000000123')).toBe('9PA000000000000123');
  });

  it('caps something long that is not a UUID', () => {
    const long = 'X'.repeat(60);
    expect(shortReference(long)!.length).toBeLessThanOrEqual(24);
    expect(shortReference(long)!.endsWith('…')).toBe(true);
  });

  it('returns null rather than an empty or invented reference', () => {
    expect(shortReference(null)).toBeNull();
    expect(shortReference('')).toBeNull();
    expect(shortReference('   ')).toBeNull();
  });
});

describe('the reference sits in the card rhythm', () => {
  const card = code('components', 'ReceiptCard.tsx');

  it('is a Row, like every other field', () => {
    expect(card).toMatch(/<Row\s+label="Reference"/);
    expect(card).not.toContain('styles.reference');
    expect(card).not.toContain('referenceValue');
  });

  it('is monospaced and selectable, since somebody has to read it back', () => {
    expect(card).toContain('rowValueMono');
    expect(card).toMatch(/selectable=\{mono\}/);
  });

  it('does not print the raw UUID on the card', () => {
    expect(card).toMatch(/shortReference\(data\.reference\)/);
    expect(card).not.toMatch(/value=\{data\.reference\}/);
  });

  it('keeps the full reference on the exported document — once, as a row', () => {
    const html = buildReceiptHtml(buildTransactionReceipt(airtime as never, owner));
    const ref = 'd627af1a-8b43-402c-a359-ef035dc23b22';

    expect(html).toContain(ref);

    expect(html.split(ref).length - 1, 'the reference is printed more than once').toBe(1);

    expect(html).not.toContain('D627AF1A');

    for (const gone of ['class="ref"', 'class="valfull"', 'class="docno"']) {
      expect(html, gone).not.toContain(gone);
    }

    expect(html).toMatch(/<span class="k">Reference<\/span>/);
  });
});

describe('the full receipt can be shown to somebody on the spot', () => {
  const full = code('components', 'FullReceipt.tsx');

  const SURFACES = [
    ['components', 'PurchaseResult.tsx'],
    ['app', 'send-internal.tsx'],
    ['app', 'send-external.tsx'],
    ['app', 'transaction-detail.tsx'],
  ] as const;

  it.each(SURFACES.map((s) => [s.join('/'), s] as const))(
    '%s offers it',
    (_label, parts) => {
      expect(code(...parts)).toContain('<ViewFullReceipt');
    },
  );

  it('prints the reference as a row, not on a plate', () => {
    expect(full).toMatch(/<Field label="Reference"/);
    for (const gone of ['refBlock', 'refLabel', 'refValue', 'REFERENCE']) {
      expect(full, gone).not.toContain(gone);
    }
  });

  it('keeps the reference selectable, which is the one thing the plate did well', () => {
    expect(full).toMatch(/<Field label="Reference"[^/]*selectable/);
    expect(full).toMatch(/selectable = false/);
    expect(full).toMatch(/selectable=\{selectable\}/);
  });

  it('shows the FULL reference, unlike the card', () => {
    expect(full).toMatch(/data\.reference/);
    expect(full).not.toContain('shortReference');
    expect(full, 'the reference must be grouped for reading, not truncated').toContain(
      'groupReferenceForDisplay(data.reference)',
    );
  });

  it('groups the reference for reading without changing what gets copied', () => {
    const grouped = groupReferenceForDisplay('PPMA3DWVB2FD1E');

    expect(grouped.replace(/\u202F/g, '')).toBe('PPMA3DWVB2FD1E');
    expect(grouped).toContain('\u202F');
    expect(grouped).toBe('PP\u202FMA3\u202FDWV\u202FB2F\u202FD1E');
    expect(grouped).not.toContain('-');
  });

  it('leaves an already-grouped reference alone', () => {
    for (const ref of ['TXN-20260910-0164', 'cd5ff015-53a8-4a0a-9f21-4b0e2d6a1c77', 'PP-XFER-6', '']) {
      expect(groupReferenceForDisplay(ref)).toBe(ref);
    }
    expect(groupReferenceForDisplay(null)).toBe('');
    expect(groupReferenceForDisplay(undefined)).toBe('');
  });

  it('carries the brand mark as a watermark, behind the content', () => {
    expect(full).toContain('styles.watermark');
    expect(full).toContain('pointerEvents="none"');

    const wm = full.slice(full.indexOf('  watermark: {'));
    expect(wm).toMatch(/position:\s*'absolute'/);
    const opacity = Number(/opacity:\s*([\d.]+)/.exec(wm)?.[1]);
    expect(opacity).toBeGreaterThan(0);
    expect(opacity).toBeLessThan(0.12);
    expect(full.slice(full.indexOf('  sheet: {'))).toMatch(/overflow:\s*'hidden'/);
  });

  it('carries every field the card drops, plus the account', () => {
    for (const field of ['data.rows.map', 'data.accountName', 'data.accountNumber', 'data.title']) {
      expect(full, field).toContain(field);
    }
  });

  it('is a document, not a themed screen', () => {
    expect(full).not.toContain('useColors');
    expect(full).toMatch(/sheet:\s*'#FFFFFF'/);
  });

  it('can actually be photographed on Android', () => {
    expect(full).toContain('collapsable={false}');
  });

  it('is where the image export comes from now', () => {
    expect(full).toMatch(/captureRef=\{documentRef\}/);

    for (const parts of [
      ['components', 'PurchaseResult.tsx'],
      ['app', 'send-internal.tsx'],
      ['app', 'send-external.tsx'],
      ['app', 'transaction-detail.tsx'],
    ] as const) {
      const src = code(...parts);
      expect(src, parts.join('/')).not.toMatch(/captureRef=\{receiptRef\}/);
      expect(src, parts.join('/')).not.toMatch(/captureRef=\{receiptCardRef\}/);
    }
  });

  it('gives the off-screen subject a width, and does not hide it', () => {
    expect(full).toMatch(/offscreenDocument: \{ position: 'absolute', left: -10000/);
    expect(full).toMatch(/width: width - 32/);
    const at = full.indexOf('offscreenDocument:');
    expect(full.slice(at, at + 160)).not.toMatch(/display: 'none'|opacity: 0/);
  });

  it('reads the width from useWindowDimensions, so a rotation cannot stale it', () => {
    expect(full).toContain('useWindowDimensions()');
    expect(full).not.toMatch(/Dimensions\.get\(/);
  });

  it('prints no sign at all, so there is no collision to separate', () => {
    expect(full).not.toContain('amountSign');
    expect(full).not.toMatch(/data\.incoming \? null : <Text/);
    expect(full).toMatch(/data\.incoming \? 'AMOUNT RECEIVED' : 'AMOUNT SENT'/);
  });

  it('closes back to the screen it was opened from', () => {
    expect(full).toContain('<Modal');
    expect(full).toMatch(/onRequestClose=\{\(\) => setOpen\(false\)\}/);
  });
});
