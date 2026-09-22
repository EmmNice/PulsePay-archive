/**
 * What a receipt masks, and what it must not.
 *
 * ## The policy, in one line
 *
 * A receipt is the document the OTHER PARTY reads. Every number that party has to check is printed
 * in full. Masking is applied by SURFACE — the glanceable transaction row — not by field.
 *
 * ## Why this test exists rather than just the behavioural ones
 *
 * Because the policy is counter-intuitive and reverting it feels like a privacy improvement. It was
 * originally the other way round, with reasonable-sounding comments at each site: "a receipt is made
 * to be forwarded", "the beneficiary's name already proves who was paid", "the number topped up is
 * personal data about whoever holds that line". Anybody could re-apply a `maskTail` here and believe
 * they were tightening something.
 *
 * They would be breaking the document instead. Two arguments, both concrete:
 *
 *   1. **A masked number cannot do the receipt's job.** An airtime receipt exists to prove which
 *      line was credited; every Nigerian network shares the same tail space, so `•••• 5678` is
 *      consistent with 0803…5678 and 0805…5678 alike, and a customer who mistyped one digit of
 *      eleven gets a receipt that looks correct. A transfer receipt exists to prove the money
 *      reached a specific account — the very thing in dispute when somebody says they were not
 *      paid. A name proves who was INTENDED; only the number proves where it went.
 *   2. **The audience argument was backwards.** The person a receipt is shared with is the other
 *      party to the payment: the beneficiary of a transfer, or the customer themselves on a top-up.
 *      They are not a stranger to hide the number from — they are the one who needs it to agree.
 *
 * The meter and smartcard numbers were never masked, for precisely reason 1. So the old policy was
 * already inconsistent with itself, and web already printed the phone number in full while mobile
 * masked it — the two platforms rendered the same document differently.
 *
 * ## What is still masked, deliberately
 *
 * The customer's OWN wallet number on their own receipt (`accountNumber`), and the transaction
 * detail ROW via `maskAccountsInTransferNote`. The row is glanced at, scrolled past and caught in
 * incidental screenshots; opening the full receipt is a deliberate act by the account holder to
 * produce a shareable document. Same number, two contexts, two rules — and that is the line to
 * keep, not "mask everything".
 */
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
    // The bullet is the tell. A value reduced to `•••• 1234` has lost the check it existed for.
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
    /*
     * The one thing a forwarded transfer receipt genuinely does not need to publish. The
     * beneficiary needs the destination; nobody needs the payer's full NUBAN, and the payer is the
     * person forwarding it.
     */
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
    // Scoped to transfers on purpose: a meter number is not an account and is needed in full.
    const note = `Electricity Bill (IKEDC) for Meter: ${METER}`;
    expect(maskAccountsInTransferNote(note, 'electricity')).toBe(note);
  });
});

describe('web prints the same document the same way', () => {
  /*
   * Source-scanned rather than rendered: what regressed before was one platform masking a field the
   * other printed, and the two files are the only places that decide it. `UnifiedReceipt.tsx` used
   * `maskAccount` on the recipient account while mobile masked the phone — same receipt, two rules.
   */
  const web = readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'pulsepay-web', 'src', 'components', 'UnifiedReceipt.tsx'),
    'utf8',
  );

  it('does not mask the recipient account', () => {
    expect(web).not.toMatch(/maskAccount\s*\(\s*recipientAccount/);
  });

  it('imports no account-masking helper at all', () => {
    // If this fails, check WHY it was reintroduced before deleting the assertion.
    expect(web).not.toMatch(/^import\s*\{[^}]*\bmaskAccount\b/m);
  });
});
