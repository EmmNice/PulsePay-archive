/**
 * `parsedBillFields`, and the promise that no generated note reaches the customer.
 *
 * ## What this is for
 *
 * Two screens showed the server's own narration to the customer:
 *
 *     Note    Airtime top-up (MTN) for 08012345678       ← transaction detail
 *     Note    Auto-fund to vault: rent                   ← transaction detail, vault movement
 *
 * and the support ticket's attached-transaction block showed neither the note nor the number, so a
 * customer opening a case to say "you credited the wrong line" could not see which line was
 * credited.
 *
 * Both now read labelled fields from `parsedBillFields`, the same parser the full receipt uses, so
 * one transaction cannot describe itself two ways on two screens. When the note matches no pattern
 * it returns `null` and nothing is rendered — we do not print our own sentence at the customer.
 *
 * ## The risk this file exists to hold
 *
 * Dropping the note is only safe while every note carrying something UNIQUE has a pattern. The
 * vault name is the proof: `Auto-fund to vault: rent` is the only place "rent" appears, so removing
 * the note without adding `VAULT` would have deleted it from the receipt. Those assertions are
 * below. When a new note shape appears, it needs a pattern here, not a fallback dump.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parsedBillFields, receiptFieldsFromNote } from '../receiptFields';

const asObject = (rows: ReturnType<typeof parsedBillFields>) =>
  rows === null ? null : Object.fromEntries(rows.map((r) => [r.label, r.value]));

describe('the four vault narrations keep the vault name', () => {
  it.each([
    ['manual deposit', 'Deposit to vault: rent'],
    ['scheduled transfer', 'Scheduled vault transfer to rent'],
    ['withdrawal', 'Vault withdrawal: rent'],
    ['matured', 'Vault matured: rent'],
  ])('%s → Vault: rent', (_kind, note) => {
    expect(asObject(parsedBillFields(note))).toEqual({ Vault: 'rent' });
  });

  it('keeps a multi-word vault name whole', () => {
    // Vault names are whatever the customer typed. Splitting one would invent a distinction.
    expect(asObject(parsedBillFields('Deposit to vault: school fees 2027'))).toEqual({
      Vault: 'school fees 2027',
    });
  });

  it('survives the numeric fallback the settle path can write', () => {
    // `vault/settle.ts` writes `#<id>` when the name is unavailable. Better than nothing.
    expect(asObject(parsedBillFields('Vault withdrawal: #42'))).toEqual({ Vault: '#42' });
  });
});

describe('parsedBillFields says null rather than guessing', () => {
  it.each([
    ['a transfer', 'Bank transfer to ADAEZE OKONKWO (0123456789) — rent'],
    ['an adjustment', 'System Adjustment'],
    ['a reversal', 'Reversal Settlement'],
    ['something never produced', 'Something the routes have never produced'],
    ['empty', ''],
    ['whitespace', '   '],
  ])('%s → null', (_kind, note) => {
    expect(parsedBillFields(note)).toBeNull();
  });

  it.each([null, undefined])('%s → null', (note) => {
    expect(parsedBillFields(note)).toBeNull();
  });

  /*
   * Null, not `[]`. A caller has to decide what "this is not a bill" means for its surface, and an
   * empty array lets it spread the result and render a heading with nothing under it.
   */
  it('is null and not an empty array, so a caller cannot spread it blindly', () => {
    expect(parsedBillFields('System Adjustment')).not.toEqual([]);
  });
});

describe('it agrees with the receipt parser on everything it does parse', () => {
  it.each([
    'Airtime top-up (MTN) for 08012345678',
    'Data bundle (GLO 1.5GB · 30 days) for 08012345678',
    'Electricity Bill (IKEDC) for Meter: 04123456789',
    'DSTV (Compact) for IUC: 7012345678',
    'Deposit to vault: rent',
  ])('%s', (note) => {
    // One parser, two callers. If these ever diverge, a transaction describes itself two ways.
    expect(parsedBillFields(note)).toEqual(receiptFieldsFromNote(note));
  });
});

describe('the transaction detail screen prints no generated note', () => {
  const screen = readFileSync(
    join(import.meta.dirname, '..', '..', 'app', 'transaction-detail.tsx'),
    'utf8',
  );
  const code = screen
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

  it('renders no "Note" row at all', () => {
    // `<DetailRow label="Note" value={displayNote} …/>` is the row that was removed.
    expect(code).not.toMatch(/label="Note"/);
  });

  it('no longer computes a masked note to display', () => {
    // If this comes back, the sentence is back with it.
    expect(code).not.toContain('displayNote');
    expect(code).not.toContain('maskAccountsInTransferNote');
  });

  it('reads the shared parser instead', () => {
    expect(code).toContain('parsedBillFields');
    expect(code).toMatch(/billFields\?\.map/);
  });

  it("still shows the customer's OWN note, which we did not generate", () => {
    // The distinction that matters: their words stay, ours go.
    expect(code).toMatch(/label="Transfer note"/);
    expect(code).toContain('tx.transferNote');
  });
});
