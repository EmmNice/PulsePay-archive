/**
 * One receipt, wherever it was shared from.
 * ─────────────────────────────────────────────────────────────────────────────
 * Before this module there was exactly one screen in the product that could produce a receipt —
 * `transaction-detail` — and it built the description inline. Every success screen ended in a tick,
 * a sentence and a Done button: no amount, no reference, no date, nothing to keep, and no way to
 * send anybody proof of the payment just made.
 *
 * The tempting fix is a share button per success screen, and that is how a product ends up with
 * five receipts that disagree. A customer holding two PulsePay documents for one payment cannot
 * tell which is authoritative, and the answer "both, they were rendered by different screens" is
 * not one a bank gets to give.
 *
 * So the description is built here, once, and these tests pin the fields that make it usable as
 * evidence: the amount, the sign, the recipient, the reference, and the refusal to invent any of
 * them.
 */
import { describe, it, expect } from 'vitest';

import { buildTransactionReceipt, buildTransferReceipt } from '../receiptFromTransaction';

const owner = { accountName: 'GODSON CHUKWUEMEKA', accountNumber: '1100090640' };

describe('a receipt built from a ledger row', () => {
  const bankTransfer = {
    amount: '5000.00',
    status: 'completed',
    type: 'bank_transfer',
    direction: 'DEBIT',
    note: 'Bank transfer to ADAEZE OKONKWO (0123456789) — rent',
    createdAt: '2026-09-05T14:30:00.000Z',
    walletTransactionReference: 'a1b2c3d4-e5f6',
    availableBalanceAfter: '19000.00',
    counterpartyName: 'ADAEZE OKONKWO',
    counterpartyBank: 'OPay',
    counterpartyAccountNumber: '0123456789',
  };

  it('names who was paid, not what kind of transaction it was', () => {
    /*
     * The title was `meta.label` once, so an exported receipt read "Transfer sent" with the
     * recipient's name nowhere on a document whose entire purpose is to prove who was paid.
     */
    expect(buildTransactionReceipt(bankTransfer, owner).title).toBe('Transfer to ADAEZE OKONKWO');
  });

  it('carries the amount, the direction and the reference', () => {
    const receipt = buildTransactionReceipt(bankTransfer, owner);
    expect(receipt.amount).toBe('₦5,000.00');
    expect(receipt.incoming).toBe(false);
    expect(receipt.reference).toBe('a1b2c3d4-e5f6');
    expect(receipt.createdAt).toBe('2026-09-05T14:30:00.000Z');
  });

  it('carries the destination bank and the destination account IN FULL', () => {
    /*
     * This asserted the opposite until now — that `0123456789` appeared NOWHERE on the receipt,
     * structured field or note. The reasoning was that a shared receipt should not publish the
     * beneficiary's account and that their name already proves who was paid.
     *
     * It gets the audience backwards. The person a transfer receipt is shared WITH is the
     * beneficiary, and the document's whole job is to prove the money reached THEIR account.
     * `•••• 6789` cannot prove it, and they already know their own number. A name proves who was
     * INTENDED; only the number proves where it went — which is exactly what is in dispute when
     * somebody says they were not paid.
     *
     * The masking that remains is by SURFACE: the transaction detail row still masks (see
     * `maskAccountsInTransferNote`), because that screen is glanced at and screenshotted
     * incidentally. Opening the full receipt is a deliberate act by the account holder.
     */
    const rows = buildTransactionReceipt(bankTransfer, owner).rows;
    expect(rows).toEqual(
      expect.arrayContaining([
        { label: 'Destination bank', value: 'OPay' },
        { label: 'Destination account', value: '0123456789' },
      ]),
    );
  });

  it('states the customer as the sender, with their own account masked', () => {
    // Not on the row — the ledger records which wallet moved, not who owns it — so it is passed in.
    const receipt = buildTransactionReceipt(bankTransfer, owner);
    expect(receipt.accountName).toBe('GODSON CHUKWUEMEKA');
    expect(receipt.accountNumber).toBe('\u2022\u2022\u2022\u2022 0640');
    expect(JSON.stringify(receipt)).not.toContain('1100090640');
  });

  it('never carries the wallet balance, whether the row records one or not', () => {
    /*
     * This test used to assert the OPPOSITE — that a receipt prints "Balance after
     * ₦19,000.00" when the ledger row has the snapshot, and omits it when it does not.
     *
     * The omit-rather-than-guess half was right and is no longer the question. A receipt is
     * built to be forwarded, so printing the balance disclosed what the sender had left to
     * whoever they sent it to. It is off every receipt now, and `balanceAfter` was deleted
     * from `ReceiptData` so no surface can reintroduce it — which is what this now checks.
     */
    const built = buildTransactionReceipt(bankTransfer, owner) as unknown as Record<string, unknown>;
    expect('balanceAfter' in built).toBe(false);
    expect(JSON.stringify(built)).not.toContain('19,000.00');
  });

  it('omits the reference rather than inventing one', () => {
    const { walletTransactionReference, ...noRef } = bankTransfer;
    expect(buildTransactionReceipt(noRef, owner).reference).toBeNull();
  });

  it('breaks a bill narration into fields a customer can read', () => {
    /*
     * A data receipt used to carry one row: `Note: Data bundle (GLO 1GB · 30 days) for
     * 08012345678`. Every fact present, none of it usable, and the number that was topped up the
     * least prominent thing on the page.
     */
    const rows = buildTransactionReceipt(
      {
        amount: '1000',
        status: 'completed',
        type: 'data',
        direction: 'DEBIT',
        note: 'Data bundle (GLO 1GB · 30 days) for 08012345678',
        createdAt: '2026-09-05T14:30:00.000Z',
      },
      owner,
    ).rows;

    expect(rows.map((r) => r.label)).not.toContain('Note');
    expect(rows.length).toBeGreaterThan(0);
  });

  /*
   * ── Reported from a real electricity receipt ──────────────────────────────
   *
   * "Account 1100090640" printed on a ₦700 electricity bill — the customer's OWN wallet number, on
   * a document they might forward as proof of payment. A bill payment does not need the payer's
   * account number, so it carries none.
   */
  it('puts no account number on a bill receipt', () => {
    const receipt = buildTransactionReceipt(
      {
        amount: '700',
        status: 'completed',
        type: 'electricity',
        direction: 'DEBIT',
        note: 'Electricity Bill (IKEJA) for Meter: 1111111111111',
        meterToken: '26362054405982757802',
        createdAt: '2026-09-13T14:03:00.000Z',
      },
      owner,
    );
    expect(receipt.accountNumber).toBeNull();
    expect(receipt.accountName).toBeNull();
    // And the wallet number appears nowhere on the document.
    expect(JSON.stringify(receipt)).not.toContain('1100090640');
    // The token still shows — the fix is about the account number, not the token.
    expect(receipt.rows).toEqual(
      expect.arrayContaining([{ label: 'Token', value: '26362054405982757802' }]),
    );
  });

  it('masks the sender account on a receipt built from the transfer response too', () => {
    const receipt = buildTransferReceipt(
      { reference: 'PP123', type: 'Bank Transfer', amount: 5000, recipient: 'ADAEZE OKONKWO', destination: 'OPay', status: 'completed' },
      owner,
    );
    expect(receipt.accountNumber).toBe('\u2022\u2022\u2022\u2022 0640');
    expect(JSON.stringify(receipt)).not.toContain('1100090640');
  });

  it('shows money arriving without a minus sign', () => {
    const receipt = buildTransactionReceipt(
      { amount: '20000', status: 'completed', type: 'funding', direction: 'CREDIT' },
      owner,
    );
    expect(receipt.incoming).toBe(true);
  });

  it('reports the real status, never a friendlier one', () => {
    // A receipt for a pending transfer must not look like a receipt for a completed one.
    expect(buildTransactionReceipt({ ...bankTransfer, status: 'processing' }, owner).statusTone).toBe(
      'pending',
    );
    expect(buildTransactionReceipt({ ...bankTransfer, status: 'failed' }, owner).statusTone).toBe(
      'destructive',
    );
  });

  it('builds without an owner, because a receipt with no sender is still a receipt', () => {
    const receipt = buildTransactionReceipt(bankTransfer);
    expect(receipt.accountName).toBeNull();
    expect(receipt.amount).toBe('₦5,000.00');
  });
});

describe("a receipt built from the transfer route's own receipt block", () => {
  const external = {
    reference: 'PP-XFER-4821',
    type: 'Bank Transfer',
    amount: 5000,
    fee: 25,
    total: 5025,
    status: 'completed',
    recipient: 'ADAEZE OKONKWO',
    destination: 'OPay',
    timestamp: '2026-09-05T14:30:00.000Z',
  };

  it('reads the reference the screen was throwing away', () => {
    /*
     * Both transfer routes have always answered with this block. Both screens called
     * `await api.post(...)` without capturing it, so the reference for the transfer the customer
     * had just made was in a response nobody read.
     */
    expect(buildTransferReceipt(external, owner).reference).toBe('PP-XFER-4821');
  });

  it('shows the fee and the total that actually left the wallet', () => {
    const rows = buildTransferReceipt(external, owner).rows;
    expect(rows).toEqual(
      expect.arrayContaining([
        { label: 'Fee', value: '₦25.00' },
        { label: 'Total debited', value: '₦5,025.00' },
      ]),
    );
  });

  it('shows no fee row for a free transfer', () => {
    // "Fee: ₦0.00" invites the question of why it is there.
    const rows = buildTransferReceipt({ ...external, fee: 0 }, owner).rows;
    expect(rows.map((r) => r.label)).not.toContain('Fee');
  });

  it('derives the total when the route did not send one', () => {
    const { total, ...noTotal } = external;
    const rows = buildTransferReceipt(noTotal, owner).rows;
    expect(rows).toEqual(
      expect.arrayContaining([{ label: 'Total debited', value: '₦5,025.00' }]),
    );
  });

  it('keeps a pending external transfer pending', () => {
    /*
     * The direction that matters. `processing` means the money has left the wallet and PulsePay is
     * still confirming it with the receiving bank; rendering that as completed would be a receipt
     * claiming an arrival that has not happened.
     */
    expect(buildTransferReceipt({ ...external, status: 'processing' }, owner).statusTone).toBe(
      'pending',
    );
  });

  it('treats an internal transfer with no status as settled', () => {
    /*
     * Only the internal route omits the status, and it omits it because there is nothing to wait
     * for: an internal transfer is a double entry that has already settled by the time the response
     * is written.
     */
    const internal = {
      reference: 'PP-INT-77',
      type: 'PulsePay Transfer',
      amount: 2000,
      recipient: 'Ada Obi',
      destination: 'PulsePay Wallet',
      timestamp: '2026-09-05T14:30:00.000Z',
    };
    expect(buildTransferReceipt(internal, owner).statusTone).toBe('success');
    expect(buildTransferReceipt(internal, owner).title).toBe('Transfer to Ada Obi');
  });

  it("includes the customer's own note, which the response does not echo back", () => {
    const rows = buildTransferReceipt(external, owner, '  rent for August  ').rows;
    expect(rows).toEqual(
      expect.arrayContaining([{ label: 'Transfer note', value: 'rent for August' }]),
    );
  });

  it('omits an empty note rather than printing a blank row', () => {
    const rows = buildTransferReceipt(external, owner, '   ').rows;
    expect(rows.map((r) => r.label)).not.toContain('Transfer note');
  });

  it('is always money leaving', () => {
    // A transfer receipt is produced by the sender. There is no incoming case on this path.
    expect(buildTransferReceipt(external, owner).incoming).toBe(false);
  });
});


describe('one identifier per identifier', () => {
  /*
   * Reported twice, in one message: "I am seeing gateway reference and reference as same number,
   * can you just keep one reference instead of duplicate" and "the full receipt doesn't have
   * transaction ID, please add them, don't fabricate".
   *
   * A transaction can carry three identifiers and the receipt was resolving them in two places —
   * `reference` and the row list — with no comparison between the two. So the same string printed
   * under two labels on the rails where the provider echoes the reference we sent it, which is most
   * bill and airtime traffic. Two labels over one value reads as two identifiers, and somebody then
   * quotes "the gateway reference" to support for something that does not independently exist.
   *
   * Nothing here is invented, which was the explicit instruction. Every value asserted is a field
   * already on the transaction; the change is which of them print, and under what name.
   */
  const base = {
    amount: '1000.00',
    status: 'completed',
    type: 'airtime',
    direction: 'DEBIT',
    createdAt: '2026-09-05T14:30:00.000Z',
    note: 'Airtime top-up (MTN) for 08012345678',
  };

  const labels = (rows: { label: string }[]) => rows.map((r) => r.label);
  const find = (rows: { label: string; value: string }[], label: string) =>
    rows.find((r) => r.label === label)?.value;

  it('prints the transaction id the full receipt never carried', () => {
    const receipt = buildTransactionReceipt({
      ...base,
      customerReference: 'TXN-20260905-0164',
      walletTransactionReference: 'a1b2c3d4-e5f6',
    });
    expect(receipt.reference).toBe('TXN-20260905-0164');
    expect(find(receipt.rows, 'Transaction ID')).toBe('a1b2c3d4-e5f6');
  });

  it('does NOT repeat the transaction id when it is already the reference', () => {
    /*
     * The fallback case: with no server-derived customer reference, `reference` IS the wallet
     * reference. Printing it again as "Transaction ID" would be the same duplication in a new
     * costume.
     */
    const receipt = buildTransactionReceipt({
      ...base,
      walletTransactionReference: 'a1b2c3d4-e5f6',
    });
    expect(receipt.reference).toBe('a1b2c3d4-e5f6');
    expect(labels(receipt.rows)).not.toContain('Transaction ID');
  });

  it('drops the gateway reference when it is the same number as the reference', () => {
    // The reported duplicate, exactly: one value, two labels.
    const receipt = buildTransactionReceipt({
      ...base,
      customerReference: 'TXN-20260905-0164',
      walletTransactionReference: 'TXN-20260905-0164',
      gatewayTransactionReference: 'TXN-20260905-0164',
    });
    expect(receipt.reference).toBe('TXN-20260905-0164');
    expect(labels(receipt.rows)).not.toContain('Gateway reference');
    expect(labels(receipt.rows)).not.toContain('Transaction ID');
  });

  it('keeps the gateway reference when it is genuinely the provider’s own', () => {
    // The whole point of the row. A distinct provider reference is the one thing a customer can
    // quote to the network, and dropping it wholesale would have been the lazy fix.
    const receipt = buildTransactionReceipt({
      ...base,
      customerReference: 'TXN-20260905-0164',
      walletTransactionReference: 'a1b2c3d4-e5f6',
      gatewayTransactionReference: 'PP0BJDQ7JYRDRX',
    });
    expect(find(receipt.rows, 'Gateway reference')).toBe('PP0BJDQ7JYRDRX');
    expect(find(receipt.rows, 'Transaction ID')).toBe('a1b2c3d4-e5f6');
  });

  it('still hides an internal reconciliation key', () => {
    // Unchanged and re-pinned: `XFER-REFUND-<id>` is PulsePay's refund plumbing, not a reference.
    const receipt = buildTransactionReceipt({
      ...base,
      type: 'reversal',
      customerReference: 'TXN-20260905-0164',
      gatewayTransactionReference: 'XFER-REFUND-8891',
    });
    expect(labels(receipt.rows)).not.toContain('Gateway reference');
    expect(JSON.stringify(receipt)).not.toContain('XFER-REFUND');
  });

  it('treats a trailing space as the same identifier, not a different one', () => {
    // An untrimmed comparison would print the duplicate this exists to suppress.
    const receipt = buildTransactionReceipt({
      ...base,
      customerReference: 'TXN-20260905-0164',
      gatewayTransactionReference: ' TXN-20260905-0164 ',
    });
    expect(labels(receipt.rows)).not.toContain('Gateway reference');
  });

  it('invents nothing when the transaction has no identifiers at all', () => {
    const receipt = buildTransactionReceipt(base);
    expect(receipt.reference).toBeNull();
    expect(labels(receipt.rows)).not.toContain('Transaction ID');
    expect(labels(receipt.rows)).not.toContain('Gateway reference');
  });
});
