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

import { buildTransactionReceipt, buildTransferReceipt, sendersNameBelongsOnReceipt } from '../receiptFromTransaction';
import { buildReceiptHtml } from '../receipt';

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

  it('is absent on a PulsePay-to-PulsePay transfer', () => {
    // The person receiving the money sees the sender in their own app.
    const internal = buildTransferReceipt(
      { type: 'PulsePay Transfer', destination: 'PulsePay Wallet', amount: 1000, recipient: 'Ada Obi' },
      owner,
    );
    expect(internal.accountName).toBeNull();
  });

  it('is present on a transfer to another bank', () => {
    const external = buildTransferReceipt(
      { type: 'Bank Transfer', destination: 'Guaranty Trust Bank', amount: 5000, recipient: 'Ada Obi' },
      owner,
    );
    expect(external.accountName).toBe(owner.accountName);
  });
});

describe('sendersNameBelongsOnReceipt', () => {
  it('says no to either PulsePay spelling', () => {
    expect(sendersNameBelongsOnReceipt({ type: 'PulsePay Transfer' })).toBe(false);
    expect(sendersNameBelongsOnReceipt({ destination: 'PulsePay Wallet' })).toBe(false);
    expect(sendersNameBelongsOnReceipt({ type: 'pulsepay transfer' })).toBe(false);
  });

  it('says yes on either signal alone, since an older route may send only one', () => {
    expect(sendersNameBelongsOnReceipt({ type: 'Bank Transfer' })).toBe(true);
    expect(sendersNameBelongsOnReceipt({ destination: 'Zenith Bank' })).toBe(true);
  });

  it('says no when it has nothing to go on', () => {
    // Silence is not a bank transfer. Defaulting the other way would put the name back on
    // every receipt built from a payload that happens to omit both fields.
    expect(sendersNameBelongsOnReceipt({})).toBe(false);
    expect(sendersNameBelongsOnReceipt({ destination: '   ' })).toBe(false);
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

describe('the success disc is a solid brand fill', () => {
  const result = code('components', 'PurchaseResult.tsx');

  it('fills with the brand coral and puts a white glyph on it', () => {
    /*
     * The tinted `accent` version was reported as looking poor, and it did: in dark mode
     * that token is #3B211D, a desaturated brown, so the app's most important moment was a
     * muddy circle with a pale salmon tick. One saturated shape and one high-contrast glyph
     * is what a confirmation should be.
     */
    expect(result).toMatch(/succeeded \? colors\.primaryFill/);
    expect(result).toMatch(/succeeded \? colors\.primaryForeground/);
  });

  it('leaves the pending tone tinted, so it does not read as an announcement', () => {
    expect(result).toMatch(/\$\{colors\.warning\}18/);
  });
});
