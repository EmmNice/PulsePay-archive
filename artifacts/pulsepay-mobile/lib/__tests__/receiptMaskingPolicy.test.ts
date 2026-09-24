import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { receiptFieldsFromNote } from '../receiptFields';
import { buildTransactionReceipt } from '../receiptFromTransaction';
import { maskAccountsInTransferNote } from '../customerFacing';

const PHONE = '08012345678';
const METER = '04123456789';
const IUC = '7012345678';
const DEST = '0123456789';

const fields = (note: string) =>
  Object.fromEntries(receiptFieldsFromNote(note).map((r) => [r.label, r.value]));

describe('a bill receipt prints the number the customer must check, in full', () => {
  it.each([
    ['airtime', `Airtime top-up (MTN) for ${PHONE}`, 'Phone number', PHONE],
    ['data', `Data bundle (GLO 1.5GB · 30 days) for ${PHONE}`, 'Phone number', PHONE],
    ['electricity', `Electricity Bill (IKEDC) for Meter: ${METER}`, 'Meter number', METER],
    ['cable', `DSTV (Compact) for IUC: ${IUC}`, 'Smartcard number', IUC],
  ])('%s: %s is complete', (_kind, note, label, expected) => {
    expect(fields(note)[label]).toBe(expected);
  });

  it.each([
    ['airtime', `Airtime top-up (MTN) for ${PHONE}`],
    ['data', `Data bundle (GLO 1.5GB · 30 days) for ${PHONE}`],
    ['electricity', `Electricity Bill (IKEDC) for Meter: ${METER}`],
    ['cable', `DSTV (Compact) for IUC: ${IUC}`],
  ])('%s carries no masking bullets at all', (_kind, note) => {
    expect(JSON.stringify(fields(note))).not.toContain('\u2022');
  });
});

describe('a transfer receipt proves which account was paid', () => {
  const transfer = {
    id: 9,
    type: 'bank_transfer',
    status: 'completed',
    amount: '5000.00',
    direction: 'DEBIT' as const,
    createdAt: '2026-09-05T14:30:00.000Z',
    note: `Bank transfer to ADAEZE OKONKWO (${DEST}) — rent`,
    counterpartyName: 'ADAEZE OKONKWO',
    counterpartyBank: 'OPay',
    counterpartyAccountNumber: DEST,
    walletTransactionReference: 'a1b2c3d4-e5f6',
  };
  const owner = { accountName: 'GODSON CHUKWUEMEKA', accountNumber: '1100090640' };

  it('prints the destination account in full', () => {
    const receipt = buildTransactionReceipt(transfer as never, owner);
    const row = receipt.rows.find((r) => r.label === 'Destination account');
    expect(row?.value).toBe(DEST);
  });

  it('does not reduce it to a tail anywhere on the document', () => {
    const json = JSON.stringify(buildTransactionReceipt(transfer as never, owner));
    expect(json).toContain(DEST);
    expect(json).not.toContain(`\u2022\u2022\u2022\u2022 ${DEST.slice(-4)}`);
  });

  it("still masks the customer's OWN wallet number on their own receipt", () => {
    const receipt = buildTransactionReceipt(transfer as never, owner);
    expect(receipt.accountNumber).toBe('\u2022\u2022\u2022\u2022 0640');
  });
});

describe('the glanceable row is a different surface and still masks', () => {
  it('masks an account inside a transfer note', () => {
    expect(maskAccountsInTransferNote(`Bank transfer to X (${DEST})`, 'bank_transfer')).toContain(
      '\u2022\u2022\u2022\u2022 6789',
    );
  });

  it('leaves a meter or smartcard note alone even there', () => {
    const note = `Electricity Bill (IKEDC) for Meter: ${METER}`;
    expect(maskAccountsInTransferNote(note, 'electricity')).toBe(note);
  });
});

describe('web prints the same document the same way', () => {
  const web = readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'pulsepay-web', 'src', 'components', 'UnifiedReceipt.tsx'),
    'utf8',
  );

  it('does not mask the recipient account', () => {
    expect(web).not.toMatch(/maskAccount\s*\(\s*recipientAccount/);
  });

  it('imports no account-masking helper at all', () => {
    expect(web).not.toMatch(/^import\s*\{[^}]*\bmaskAccount\b/m);
  });
});
