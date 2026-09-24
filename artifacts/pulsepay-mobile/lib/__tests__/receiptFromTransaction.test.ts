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
    const rows = buildTransactionReceipt(bankTransfer, owner).rows;
    expect(rows).toEqual(
      expect.arrayContaining([
        { label: 'Destination bank', value: 'OPay' },
        { label: 'Destination account', value: '0123456789' },
      ]),
    );
  });

  it('states the customer as the sender, with their own account masked', () => {
    const receipt = buildTransactionReceipt(bankTransfer, owner);
    expect(receipt.accountName).toBe('GODSON CHUKWUEMEKA');
    expect(receipt.accountNumber).toBe('\u2022\u2022\u2022\u2022 0640');
    expect(JSON.stringify(receipt)).not.toContain('1100090640');
  });

  it('never carries the wallet balance, whether the row records one or not', () => {
    const built = buildTransactionReceipt(bankTransfer, owner) as unknown as Record<string, unknown>;
    expect('balanceAfter' in built).toBe(false);
    expect(JSON.stringify(built)).not.toContain('19,000.00');
  });

  it('omits the reference rather than inventing one', () => {
    const { walletTransactionReference, ...noRef } = bankTransfer;
    expect(buildTransactionReceipt(noRef, owner).reference).toBeNull();
  });

  it('breaks a bill narration into fields a customer can read', () => {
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
    expect(JSON.stringify(receipt)).not.toContain('1100090640');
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
    expect(buildTransferReceipt({ ...external, status: 'processing' }, owner).statusTone).toBe(
      'pending',
    );
  });

  it('treats an internal transfer with no status as settled', () => {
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
    expect(buildTransferReceipt(external, owner).incoming).toBe(false);
  });
});

describe('one identifier per identifier', () => {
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
    const receipt = buildTransactionReceipt({
      ...base,
      walletTransactionReference: 'a1b2c3d4-e5f6',
    });
    expect(receipt.reference).toBe('a1b2c3d4-e5f6');
    expect(labels(receipt.rows)).not.toContain('Transaction ID');
  });

  it('drops the gateway reference when it is the same number as the reference', () => {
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
