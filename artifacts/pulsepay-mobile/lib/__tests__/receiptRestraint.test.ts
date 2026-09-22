/**
 * What a receipt is allowed to say, and how tall it may be.
 *
 * The success screen was reported as "looking poor" and "so long, all very down" — the
 * customer had to scroll a confirmation screen, and two of the rows they scrolled past told
 * them nothing. Both instructions were explicit: the name belongs on bank transfers only,
 * and the balance should not be on a receipt at all.
 *
 * Turning that into rules rather than edits, because a receipt accretes rows. Every one of
 * Type, Date, Time, Status and Amount was on this card once and had to be taken off again;
 * "From" and "Balance after" are the same story one round later.
 *
 * ── THE BALANCE WAS ALSO A DISCLOSURE ────────────────────────────────────────────
 *
 * Worth stating separately, because "it made the card too tall" undersells it. A receipt
 * exists to be forwarded — there is a Share button on the screen — so a receipt carrying
 * "Balance after ₦2,490.00" told whoever received it what the sender had left in their
 * wallet. Somebody proving they paid ₦97 for airtime was disclosing their balance to do it.
 * The field is deleted from `ReceiptData`, not merely unrendered, so no surface can bring
 * it back on its own.
 */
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

/* ── The balance is off every receipt ──────────────────────────────────────────── */

describe('no receipt carries the wallet balance', () => {
  it('is not a field on ReceiptData at all', () => {
    // Deleted, not left optional: an optional field is one line away from being rendered.
    expect(code('lib', 'receipt.ts')).not.toMatch(/balanceAfter\??:/);
  });

  it('is not built, even from a row that records one', () => {
    for (const tx of [airtime, bankTransfer]) {
      const built = buildTransactionReceipt(tx as never, owner) as unknown as Record<string, unknown>;
      expect('balanceAfter' in built).toBe(false);
      // The value itself must not have leaked into a row either.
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
    // And the CSS that styled it went too, rather than being left as dead rules.
    expect(code('lib', 'receipt.ts')).not.toMatch(/\.balance \{/);
  });
});

/* ── The sender's name is for bank transfers ───────────────────────────────────── */

describe("the sender's name appears on bank transfers and nowhere else", () => {
  it('is absent from an airtime receipt', () => {
    /*
     * "From: Godson Chukwuemeka" on a ₦97 airtime receipt tells the only person who will
     * ever read it something they already know, and it cost a row on a card that was
     * taller than the screen.
     */
    expect(buildTransactionReceipt(airtime as never, owner).accountName).toBeNull();
  });

  it('is present on a bank transfer, which is proof of who paid', () => {
    expect(buildTransactionReceipt(bankTransfer as never, owner).accountName).toBe(owner.accountName);
  });

  it('is absent on an INBOUND credit, where the label was actively wrong', () => {
    /*
     * `accountName` is the account holder's own name under a label reading "From". On money
     * arriving, the holder is the person who RECEIVED it — so the receipt named the wrong
     * party. Direction is part of the test, not just the rail.
     */
    const inbound = { ...bankTransfer, direction: 'CREDIT', type: 'funding' };
    expect(buildTransactionReceipt(inbound as never, owner).accountName).toBeNull();
  });

  it('is present on a PulsePay-to-PulsePay transfer too', () => {
    /*
     * Corrected on instruction. The first version left the name off an internal transfer,
     * reasoning that the recipient sees the sender in their own app — but what the app shows
     * is not what a forwarded PDF says, and a transfer receipt naming nobody is not proof of
     * anything. The receipt leaves PulsePay on both rails.
     */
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
    // The ledger spelling of the same thing — `transfer_out`, not "PulsePay Transfer".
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
    /*
     * `accountName` is the holder's OWN name under a label reading "From". Inbound, the
     * holder is the person who received the money, so the receipt named the wrong party.
     */
    expect(receiptShowsSender('transfer_in', false)).toBe(false);
    expect(receiptShowsSender('bank_transfer', false)).toBe(false);
  });

  it('says no when it has nothing to go on', () => {
    expect(receiptShowsSender(null, true)).toBe(false);
    expect(receiptShowsSender('', true)).toBe(false);
  });
});

/* ── The card has to fit ───────────────────────────────────────────────────────── */

describe('the receipt card does not push the Done button off the screen', () => {
  const card = code('components', 'ReceiptCard.tsx');

  it('does not repeat the success tick the screen already shows', () => {
    /*
     * A 56px disc sat here, about 200px below the 84px one at the top of the same screen.
     * Two ticks about one event, and the lower one meant the card led with a symbol instead
     * of with the amount.
     */
    expect(card).not.toMatch(/styles\.icon/);
    expect(card).not.toMatch(/icon: \{/);
  });

  it('still states the status, in words', () => {
    // What replaces the glyph. "Completed" survives a photocopy, a colour-blind reader and
    // a forwarded screenshot; a tick does not necessarily do any of those.
    expect(card).toContain('data.statusLabel');
  });

  it('leads with the amount', () => {
    const amountAt = card.indexOf('styles.amount');
    const statusAt = card.indexOf('styles.status');
    expect(amountAt).toBeGreaterThan(-1);
    expect(amountAt).toBeLessThan(statusAt);
  });

  it('is bounded in the rows it can carry', () => {
    /*
     * The real defence against this screen growing again. Six rows plus a reference is
     * about 300pt, which fits under the hero on a 780dp device; nine rows did not.
     */
    const built = buildTransactionReceipt(bankTransfer as never, owner);
    expect(built.rows.length).toBeLessThanOrEqual(6);
  });

  it('reserves less vertical padding than it used to', () => {
    const at = card.indexOf('card: {');
    const block = card.slice(at, card.indexOf('},', at));
    // 20 all round became 18/16/18, and the 6pt inter-child gap became 4.
    expect(block).toMatch(/paddingTop:\s*16/);
    expect(block).toMatch(/gap:\s*4/);
    expect(block).not.toMatch(/padding:\s*20/);
  });
});

/* ── The tick reads as brand, not as a washed-out green ────────────────────────── */

describe('the success disc is a solid brand fill, defined once', () => {
  const header = code('components', 'SuccessHeader.tsx');

  it('fills with the brand coral and puts a white glyph on it', () => {
    /*
     * The tinted `accent` version was reported as looking poor, and it did: in dark mode
     * that token is #3B211D, a desaturated brown, so the app's most important moment was a
     * muddy circle with a pale salmon tick. One saturated shape and one high-contrast glyph
     * is what a confirmation should be.
     */
    expect(header).toMatch(/succeeded \? colors\.primaryFill/);
    expect(header).toMatch(/succeeded \? colors\.primaryForeground/);
  });

  it('leaves the pending tone tinted, so it does not read as an announcement', () => {
    expect(header).toMatch(/\$\{colors\.warning\}18/);
  });

  it('is what all three payment screens use', () => {
    /*
     * The point of extracting it. Three screens end a money movement and each drew its own
     * version, which is how the two transfer screens ended up drawing NO disc and NO heading
     * on their normal path — a defect only visible once `ReceiptCard`'s duplicate tick was
     * removed and there was nothing left.
     */
    for (const file of [
      ['components', 'PurchaseResult.tsx'],
      ['app', 'send-internal.tsx'],
      ['app', 'send-external.tsx'],
    ] as const) {
      const src = code(...file);
      expect(src, file.join('/')).toContain('<SuccessHeader');
      // And no local copy left behind.
      expect(src, file.join('/')).not.toMatch(/successIcon|styles\.icon\b/);
    }
  });

  it('draws the heading on the receipt path too, not only on the fallback', () => {
    /*
     * The actual bug. `<SuccessHeader>` has to sit OUTSIDE the `transferReceipt ? … : …`
     * branch, so a transfer that returned its receipt still says it succeeded.
     */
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


/* ── The minus sign must not weld onto the naira sign ──────────────────────────── */

describe('the amount does not look struck through', () => {
  const card = code('components', 'ReceiptCard.tsx');

  /**
   * Measured through the real font, at the real size, because this defect is geometry and
   * nothing else. Reported three times; I twice looked for a `textDecorationLine` that was
   * never there.
   */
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

    // The hyphen's bar sits inside the naira's vertical range, so they read as one stroke.
    expect(minus.bbox.minY).toBeGreaterThan(naira.bbox.minY);
    expect(minus.bbox.maxY).toBeLessThan(naira.bbox.maxY);

    // And the painted gap between them is tiny at this size — about 3.7px before tracking.
    const gap = toPx(minus.advanceWidth - minus.bbox.maxX + naira.bbox.minX);
    expect(gap).toBeLessThan(4);
  });

  it('never sets the sign and the amount as one string', () => {
    // `{data.incoming ? '' : '-'}{data.amount}` inside a single Text is the defect.
    expect(card).not.toMatch(/\{data\.incoming \? '' : '-'\}\s*\{data\.amount\}/);
  });

  it('gives the sign its own element and real clearance', () => {
    expect(card).toContain('styles.amountSign');
    const at = card.indexOf('amountSign: {');
    expect(at).toBeGreaterThan(-1);
    const block = card.slice(at, card.indexOf('}', at));
    const margin = Number(/marginRight:\s*(\d+(?:\.\d+)?)/.exec(block)?.[1]);
    /*
     * Enough to beat the ~3.7px the glyphs leave on their own. 7px reads as a space rather
     * than as a typo, and still less than a full word space at this size.
     */
    expect(margin).toBeGreaterThanOrEqual(5);
  });

  it('keeps the negative tracking off the sign', () => {
    // The tightening is what closed the gap. It belongs on the digits, which have nothing
    // to collide with.
    const at = card.indexOf('amountSign: {');
    expect(card.slice(at, card.indexOf('}', at))).not.toContain('letterSpacing');
    const amountAt = card.indexOf('amount: {');
    expect(card.slice(amountAt, card.indexOf('}', amountAt))).toContain('letterSpacing: -0.6');
  });

  it('stays on one line', () => {
    // Two Texts in a row, baseline-aligned — not stacked.
    const at = card.indexOf('amountRow: {');
    const block = card.slice(at, card.indexOf('}', at));
    expect(block).toContain("flexDirection: 'row'");
    expect(block).toContain("alignItems: 'baseline'");
  });

  it('shows no sign at all on money arriving', () => {
    expect(card).toMatch(/data\.incoming \? null :/);
  });
});

/* ── The reference is quotable, not a wall of hex ──────────────────────────────── */

describe('shortReference', () => {
  it('takes the first group of a UUID, uppercased', () => {
    /*
     * The reported defect: `7cd47593-f981-48e3-a4dd-97bd944a20f5`, 36 characters of hex
     * across the full width of the card under four short rows. The same form the statement
     * PDF prints, for the same reason — support resolves on a prefix, and nobody reads
     * thirty-six characters down a phone line.
     */
    expect(shortReference('7cd47593-f981-48e3-a4dd-97bd944a20f5')).toBe('7CD47593');
    expect(shortReference('D627AF1A-8B43-402C-A359-EF035DC23B22')).toBe('D627AF1A');
  });

  it('leaves a short provider reference alone', () => {
    // Already meaningful and already quotable. Truncating it would lose information.
    expect(shortReference('PP-XFER-1234')).toBe('PP-XFER-1234');
    expect(shortReference('9PA000000000000123')).toBe('9PA000000000000123');
  });

  it('caps something long that is not a UUID', () => {
    const long = 'X'.repeat(60);
    expect(shortReference(long)!.length).toBeLessThanOrEqual(24);
    expect(shortReference(long)!.endsWith('…')).toBe(true);
  });

  it('returns null rather than an empty or invented reference', () => {
    // A blank reference on a document used as proof is worse than no reference row.
    expect(shortReference(null)).toBeNull();
    expect(shortReference('')).toBeNull();
    expect(shortReference('   ')).toBeNull();
  });
});

describe('the reference sits in the card rhythm', () => {
  const card = code('components', 'ReceiptCard.tsx');

  it('is a Row, like every other field', () => {
    expect(card).toMatch(/<Row\s+label="Reference"/);
    // The old centred full-width block, gone.
    expect(card).not.toContain('styles.reference');
    expect(card).not.toContain('referenceValue');
  });

  it('is monospaced and selectable, since somebody has to read it back', () => {
    // `1`, `l` and `I` are the same glyph in most proportional faces.
    expect(card).toContain('rowValueMono');
    expect(card).toMatch(/selectable=\{mono\}/);
  });

  it('does not print the raw UUID on the card', () => {
    expect(card).toMatch(/shortReference\(data\.reference\)/);
    expect(card).not.toMatch(/value=\{data\.reference\}/);
  });

  it('keeps the full reference on the exported document — once, as a row', () => {
    /*
     * ── THIS ASSERTION CHANGED, AND THE OLD ONE IS WHY ──────────────────────────────
     *
     * It required BOTH `D627AF1A` and the full UUID, because the exported document printed the
     * reference in a panel at the foot carrying the short form above the complete one — plus a third
     * copy as a document number in the masthead.
     *
     * Removed on instruction, asked twice: "I said the reference, don't put it on a special plate,
     * add it same role with others." The short form went with the panel, because `shortReference` is
     * a CARD affordance — it exists for a surface where thirty-six characters of hex spoiled the
     * composition, and a page has no such problem.
     *
     * So the assertions invert. The document must carry the reference in FULL, exactly ONCE, as an
     * ordinary row like every other field.
     */
    const html = buildReceiptHtml(buildTransactionReceipt(airtime as never, owner));
    const ref = 'd627af1a-8b43-402c-a359-ef035dc23b22';

    // Complete — this is the copy somebody may be asked to match exactly.
    expect(html).toContain(ref);

    /*
     * And once. Counted rather than merely present: the whole complaint alongside this one was
     * "I am seeing gateway reference and reference as same number, can you just keep one reference
     * instead of duplicate", and a document repeating its own reference three times in three styles
     * is the same fault by a different route.
     */
    expect(html.split(ref).length - 1, 'the reference is printed more than once').toBe(1);

    // No short form, because that was the panel's. Upper-cased, so this cannot pass on the full value.
    expect(html).not.toContain('D627AF1A');

    // And no plate: neither the foot panel nor the masthead document number.
    for (const gone of ['class="ref"', 'class="valfull"', 'class="docno"']) {
      expect(html, gone).not.toContain(gone);
    }

    // It is a row, with the same label markup as Destination account and Transaction ID.
    expect(html).toMatch(/<span class="k">Reference<\/span>/);
  });
});


/* ── The full receipt is reachable without leaving the app ─────────────────────── */

describe('the full receipt can be shown to somebody on the spot', () => {
  const full = code('components', 'FullReceipt.tsx');

  /**
   * The case that prompted this, in the owner's words:
   *
   *   "if I go to buy something I can't show the person this one, I will have to go home to
   *    view the full one"
   *
   * The compact card is a summary — deliberately, it was pushing the Done button off the
   * screen — and the only complete version was the exported PDF, which means the share sheet,
   * a file manager and a PDF viewer while somebody stands waiting.
   */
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
    /*
     * On instruction, and the second time it was asked for: "I said the reference, don't put it on a
     * special plate, add it same role with others."
     *
     * The first attempt read the instruction as being about FORMATTING — the reference printed as one
     * unbroken run, so it was grouped for reading — and left the panel it sat in: a tinted block with
     * its own uppercase REFERENCE heading and a monospaced value, a small framed exhibit under the
     * fields. The panel was the thing being objected to.
     *
     * `ReceiptCard` had already made this change; its own comment reads "THE REFERENCE IS A ROW NOW,
     * NOT A BLOCK OF HEX". This document and the exported PDF never followed, which is the whole
     * reason it had to be asked for twice.
     *
     * Asserted as the absence of the panel AND the presence of the shared `Field`, so satisfying one
     * without the other fails.
     */
    expect(full).toMatch(/<Field label="Reference"/);
    for (const gone of ['refBlock', 'refLabel', 'refValue', 'REFERENCE']) {
      expect(full, gone).not.toContain(gone);
    }
  });

  it('keeps the reference selectable, which is the one thing the plate did well', () => {
    /*
     * It was `selectable` inside the panel, and losing that would have made this a downgrade: the
     * reference is the one value on the sheet somebody has a real reason to lift off it.
     *
     * `Field` therefore takes an opt-in flag rather than making every row selectable — a long-press
     * anywhere on a document that exists to be held up and photographed should do nothing.
     */
    expect(full).toMatch(/<Field label="Reference"[^/]*selectable/);
    expect(full).toMatch(/selectable = false/);
    expect(full).toMatch(/selectable=\{selectable\}/);
  });

  it('shows the FULL reference, unlike the card', () => {
    /*
     * The card prints the first group because thirty-six characters of hex spoiled its
     * composition. Here there is a page to spend, and this is the copy somebody may be asked
     * to match exactly.
     *
     * The claim is COMPLETENESS, so the assertion is that nothing truncates it — `shortReference` must
     * not appear. It used to also pin the literal `{data.reference}`, which conflated "complete" with
     * "unformatted" and failed when the reference was grouped for reading on instruction: it printed
     * as one run of fourteen characters, `PPMA3DWVB2FD1E`, beside references elsewhere that arrive
     * pre-grouped like `TXN-20260910-0164`.
     *
     * `groupReferenceForDisplay` inserts narrow no-break spaces and removes nothing, so every character
     * is still on the page and still selectable. The value STORED and COPIED stays unbroken, which is
     * the property that matters for an exact match — see that function for why the stored form must not
     * gain separators.
     */
    expect(full).toMatch(/data\.reference/);
    expect(full).not.toContain('shortReference');
    expect(full, 'the reference must be grouped for reading, not truncated').toContain(
      'groupReferenceForDisplay(data.reference)',
    );
  });

  it('groups the reference for reading without changing what gets copied', () => {
    /*
     * Reported as "the reference don't make it special arrange it like the rest".
     *
     * The requirement pulls two ways. A reference is read aloud to support and typed into forms, so it
     * needs structure — but `publicReference.ts` chose an un-hyphenated form on purpose, because the
     * reference has to "survive a copy-paste without a hyphen being eaten by a line break", and a
     * copied value that no longer matches the database is worse than an ugly one.
     *
     * Resolved the way a card number is: grouped on screen, canonical underneath. The separator is a
     * narrow no-break space, which groups visually while adding no character anybody would read back.
     */
    const grouped = groupReferenceForDisplay('PPMA3DWVB2FD1E');

    // Every character survives, in order — grouping, not truncation or transformation.
    expect(grouped.replace(/\u202F/g, '')).toBe('PPMA3DWVB2FD1E');
    // And it is actually grouped.
    expect(grouped).toContain('\u202F');
    expect(grouped).toBe('PP\u202FMA3\u202FDWV\u202FB2F\u202FD1E');
    // A hyphen would be read back as part of the reference and typed into a support form.
    expect(grouped).not.toContain('-');
  });

  it('leaves an already-grouped reference alone', () => {
    /*
     * `TXN-20260910-0164` and a UUID both arrive with their own structure. Regrouping them would
     * produce a third format for the same job, which is the inconsistency being fixed rather than a
     * fix for it.
     */
    for (const ref of ['TXN-20260910-0164', 'cd5ff015-53a8-4a0a-9f21-4b0e2d6a1c77', 'PP-XFER-6', '']) {
      expect(groupReferenceForDisplay(ref)).toBe(ref);
    }
    // Null and undefined degrade to an empty string rather than "null" on a receipt.
    expect(groupReferenceForDisplay(null)).toBe('');
    expect(groupReferenceForDisplay(undefined)).toBe('');
  });

  it('carries the brand mark as a watermark, behind the content', () => {
    /*
     * Requested: "for the receipt put outer logo as watermark". It is also the better answer to the
     * question the removed "Computer-generated receipt" line was trying to answer — whether a forwarded
     * document is genuine — because it is part of the artwork rather than a sentence anyone can retype.
     *
     * Asserted as a property: absolutely positioned so it sits behind, faint enough not to compete with
     * the figures, and non-interactive so it cannot swallow a tap on the reference.
     */
    expect(full).toContain('styles.watermark');
    expect(full).toContain('pointerEvents="none"');

    const wm = full.slice(full.indexOf('  watermark: {'));
    expect(wm).toMatch(/position:\s*'absolute'/);
    // A watermark that competes with the numbers has stopped being a watermark.
    const opacity = Number(/opacity:\s*([\d.]+)/.exec(wm)?.[1]);
    expect(opacity).toBeGreaterThan(0);
    expect(opacity).toBeLessThan(0.12);
    // Clipped by the sheet, or a rotated mark bleeds past the paper's edge on a narrow phone.
    expect(full.slice(full.indexOf('  sheet: {'))).toMatch(/overflow:\s*'hidden'/);
  });

  it('carries every field the card drops, plus the account', () => {
    for (const field of ['data.rows.map', 'data.accountName', 'data.accountNumber', 'data.title']) {
      expect(full, field).toContain(field);
    }
  });

  it('is a document, not a themed screen', () => {
    /*
     * Light in both themes, on purpose. It is held up to a stranger or photographed: a white
     * sheet reads as a receipt at a glance, where the same content on a dark app background
     * reads as a phone screen somebody is showing you. It also matches the exported PDF, so
     * the thing shown at the counter and the thing emailed later are one document.
     */
    expect(full).not.toContain('useColors');
    expect(full).toMatch(/sheet:\s*'#FFFFFF'/);
  });

  it('can actually be photographed on Android', () => {
    // Without `collapsable={false}` the platform may flatten the view out of the native
    // hierarchy and view-shot captures nothing. The same invariant ReceiptCard carries.
    expect(full).toContain('collapsable={false}');
  });

  it('is where the image export comes from now', () => {
    /*
     * The other half of the report — "when they tap download it should be the full receipt
     * instead of this short". `exportReceiptImage` captures a ref, and that ref used to be the
     * compact card, so the image handed over the summary. It is the full document now.
     */
    expect(full).toMatch(/captureRef=\{documentRef\}/);

    /*
     * And NO screen photographs its own CARD. That is the invariant, and it is narrower than the
     * one that was here before — which said no screen may pass a ref at all.
     *
     * That earlier rule was too blunt, and the report came back within the hour: "image option for
     * download is no longer showing on the app". Removing the capture removed the option, because
     * `ShareReceipt` honestly reduces its sheet to the PDF when it has nothing to photograph. The
     * content was right and the feature was gone.
     *
     * So the detail screen passes a ref again — `documentRef`, pointing at an off-screen
     * `FullReceiptDocument` (see `useReceiptDocumentCapture`), NOT at the card. `receiptRef` and
     * `receiptCardRef` are the card refs on these screens, and those are what must never reach the
     * share sheet.
     */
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
    /*
     * The two ways an off-screen capture comes out wrong, both asserted because neither is visible
     * in review:
     *
     *  · `display: none` / `opacity: 0` — view-shot photographs what the platform DREW, so a view
     *    that was never drawn yields a blank image. Positioning it off-screen keeps it drawn.
     *  · no width — `styles.sheet` has none of its own (inside the modal it fills the ScrollView),
     *    and an absolutely positioned parent gives it nothing to fill, so the capture is a sliver.
     */
    expect(full).toMatch(/offscreenDocument: \{ position: 'absolute', left: -10000/);
    expect(full).toMatch(/width: width - 32/);
    const at = full.indexOf('offscreenDocument:');
    expect(full.slice(at, at + 160)).not.toMatch(/display: 'none'|opacity: 0/);
  });

  it('reads the width from useWindowDimensions, so a rotation cannot stale it', () => {
    // A module-level `Dimensions.get` is captured once at import and would leave the photographed
    // sheet laid out for the previous orientation.
    expect(full).toContain('useWindowDimensions()');
    expect(full).not.toMatch(/Dimensions\.get\(/);
  });

  it('prints no sign at all, so there is no collision to separate', () => {
    /*
     * This used to require the opposite — an `amountSign` element and a `data.incoming ? null :`
     * guard — as the second half of the "minus welds onto the naira" fix. The collision guard is
     * still needed and still enforced, but only on `ReceiptCard.tsx` (see "the amount does not
     * look struck through" above), which is the surface that still carries a sign.
     *
     * The full receipt no longer has one. It is the document the customer SHARES with the person
     * they paid, and from that side a leading minus reads as a deduction against them rather than
     * as money received. The direction is stated in words immediately above — AMOUNT SENT or
     * AMOUNT RECEIVED — so the sign was a weaker restatement of a fact the label already makes,
     * and the weaker one was the one open to being misread.
     *
     * Asserted as an ABSENCE so re-adding a sign here fails rather than passing quietly.
     */
    expect(full).not.toContain('amountSign');
    expect(full).not.toMatch(/data\.incoming \? null : <Text/);
    // The label is what carries the direction now, so it must still be there.
    expect(full).toMatch(/data\.incoming \? 'AMOUNT RECEIVED' : 'AMOUNT SENT'/);
  });

  it('closes back to the screen it was opened from', () => {
    // A modal, not a route: dismissing must not risk unwinding the success screen.
    expect(full).toContain('<Modal');
    expect(full).toMatch(/onRequestClose=\{\(\) => setOpen\(false\)\}/);
  });
});
