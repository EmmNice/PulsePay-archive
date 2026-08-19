import { describe, it, expect } from 'vitest';
import { spendByCategory, summariseMoney, type RawTransaction } from '../transactionsLogic';

/**
 * These two functions back the Money tab's headline figures, so the properties
 * that matter most are the EXCLUSIONS — an unsettled or internal row counted as
 * spending tells the customer they spent money they still have.
 */

const MY_WALLET = 1;

function tx(over: Partial<RawTransaction>): RawTransaction {
  return {
    id: Math.floor(Math.random() * 1e6),
    amount: '1000',
    type: 'transfer_out',
    status: 'completed',
    createdAt: '2026-08-01T10:00:00.000Z',
    fromWalletId: MY_WALLET,
    toWalletId: 2,
    ...over,
  } as RawTransaction;
}

describe('summariseMoney', () => {
  it('totals settled outgoing rows as money out', () => {
    const s = summariseMoney([tx({ amount: '1000' }), tx({ amount: '500' })], MY_WALLET);
    expect(s.moneyOut).toBe(1500);
    expect(s.moneyIn).toBe(0);
    expect(s.net).toBe(-1500);
  });

  it('totals settled incoming rows as money in', () => {
    const s = summariseMoney(
      [tx({ type: 'funding', fromWalletId: null, toWalletId: MY_WALLET, amount: '2000' })],
      MY_WALLET,
    );
    expect(s.moneyIn).toBe(2000);
    expect(s.moneyOut).toBe(0);
    expect(s.net).toBe(2000);
  });

  it('EXCLUDES unsettled rows and reports how many were skipped', () => {
    const s = summariseMoney(
      [tx({ amount: '1000' }), tx({ amount: '9999', status: 'pending' }), tx({ amount: '5555', status: 'failed' })],
      MY_WALLET,
    );
    // Only the settled ₦1,000 counts — a pending or failed debit has not moved.
    expect(s.moneyOut).toBe(1000);
    expect(s.unsettledCount).toBe(2);
  });

  it('never returns NaN for a malformed amount', () => {
    const s = summariseMoney([tx({ amount: 'not-a-number' })], MY_WALLET);
    expect(Number.isFinite(s.moneyOut)).toBe(true);
    expect(Number.isFinite(s.net)).toBe(true);
  });

  it('returns zeroes for an empty ledger rather than throwing', () => {
    const s = summariseMoney([], MY_WALLET);
    expect(s).toMatchObject({ moneyIn: 0, moneyOut: 0, net: 0, unsettledCount: 0, internalCount: 0 });
  });
});

describe('spendByCategory', () => {
  it('groups outgoing spend by category, largest first', () => {
    const rows = [
      tx({ type: 'airtime', amount: '200' }),
      tx({ type: 'electricity', amount: '2000' }),
      tx({ type: 'airtime', amount: '300' }),
    ];
    const cats = spendByCategory(rows, MY_WALLET);
    expect(cats[0].category).toBe('electricity');
    expect(cats[0].total).toBe(2000);
    expect(cats[1].category).toBe('airtime');
    expect(cats[1].total).toBe(500);
    expect(cats[1].count).toBe(2);
  });

  it('percentages are shares of total spend and sum to ~100', () => {
    const rows = [tx({ type: 'airtime', amount: '250' }), tx({ type: 'electricity', amount: '750' })];
    const cats = spendByCategory(rows, MY_WALLET);
    expect(cats.find((c) => c.category === 'electricity')?.percent).toBeCloseTo(75, 1);
    expect(cats.find((c) => c.category === 'airtime')?.percent).toBeCloseTo(25, 1);
    const sum = cats.reduce((a, c) => a + c.percent, 0);
    expect(sum).toBeCloseTo(100, 1);
  });

  it('excludes unsettled rows, so the breakdown reconciles with summariseMoney', () => {
    const rows = [tx({ type: 'airtime', amount: '500' }), tx({ type: 'airtime', amount: '9999', status: 'failed' })];
    const cats = spendByCategory(rows, MY_WALLET);
    const summary = summariseMoney(rows, MY_WALLET);
    const catTotal = cats.reduce((a, c) => a + c.total, 0);
    expect(catTotal).toBe(summary.moneyOut);
  });

  it('ignores incoming rows — this is spending, not cash flow', () => {
    const rows = [tx({ type: 'funding', fromWalletId: null, toWalletId: MY_WALLET, amount: '5000' })];
    expect(spendByCategory(rows, MY_WALLET)).toEqual([]);
  });

  it('returns an empty list, not a divide-by-zero, when there is no spending', () => {
    expect(spendByCategory([], MY_WALLET)).toEqual([]);
  });
});
