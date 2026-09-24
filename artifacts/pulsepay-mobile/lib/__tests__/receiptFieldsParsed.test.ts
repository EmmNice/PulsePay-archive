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
    expect(asObject(parsedBillFields('Deposit to vault: school fees 2027'))).toEqual({
      Vault: 'school fees 2027',
    });
  });

  it('survives the numeric fallback the settle path can write', () => {
    expect(asObject(parsedBillFields('Vault withdrawal: #42'))).toEqual({ Vault: '#42' });
  });
});

describe('airtime parses in every form this product actually produces', () => {
  it.each([
    ['the raw note the route writes', 'Airtime top-up (MTN) for 08012345678'],
    ['the tidied title the server derives', 'Airtime Top Up (MTN) for 08012345678'],
    ['the unhyphenated spelling', 'Airtime topup (MTN) for 08012345678'],
  ])('%s', (_kind, note) => {
    expect(asObject(parsedBillFields(note))).toEqual({
      Network: 'MTN',
      'Phone number': '08012345678',
    });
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
    expect(code).not.toMatch(/label="Note"/);
  });

  it('no longer computes a masked note to display', () => {
    expect(code).not.toContain('displayNote');
    expect(code).not.toContain('maskAccountsInTransferNote');
  });

  it('reads the shared parser instead', () => {
    expect(code).toContain('parsedBillFields');
    expect(code).toMatch(/billFields\?\.map/);
  });

  it('feeds it tx.note, not the lossy displayTitle', () => {
    expect(code).toMatch(/parsedBillFields\(\s*sanitizeCustomerNote\(tx\.note\)/);
    expect(code).not.toMatch(/parsedBillFields\([^)]*displayTitle/);
  });

  it("still shows the customer's OWN note, which we did not generate", () => {
    expect(code).toMatch(/label="Transfer note"/);
    expect(code).toContain('tx.transferNote');
  });
});
