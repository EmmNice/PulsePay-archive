import { describe, expect, it } from 'vitest';
import {
  CARD_TX_TYPES,
  categoryLabel,
  categoryVisual,
  classifyTransaction,
  FILTERABLE_CATEGORIES,
  filterTransactions,
  matchesTransactionSearch,
  groupByDay,
  humaniseType,
  isSettled,
  monthlySummary,
  parseAmount,
  transactionTimeline,
  statusPresentation,
  txDescription,
  txNarration,
  txSubtitle,
  txTitle,
  txDirection,
  type RawTransaction,
} from '../transactionsLogic';

const tx = (over: Partial<RawTransaction>): RawTransaction => ({
  id: 1,
  type: 'transfer_out',
  amount: '1000.00',
  status: 'completed',
  createdAt: '2026-08-10T10:00:00.000Z',
  ...over,
});

describe('classifyTransaction', () => {
  it('maps known types to their canonical direction, category and label', () => {
    expect(classifyTransaction(tx({ type: 'transfer_out' }))).toMatchObject({
      direction: 'out',
      category: 'transfer',
      label: 'Transfer sent',
    });
    expect(classifyTransaction(tx({ type: 'transfer_in' }))).toMatchObject({
      direction: 'in',
      category: 'transfer',
    });
    expect(classifyTransaction(tx({ type: 'funding' }))).toMatchObject({ direction: 'in', category: 'funding' });
    expect(classifyTransaction(tx({ type: 'airtime' }))).toMatchObject({ direction: 'out', category: 'airtime' });
  });

  it('is case-insensitive on the type key', () => {
    expect(classifyTransaction(tx({ type: 'TRANSFER_IN' })).direction).toBe('in');
    expect(classifyTransaction(tx({ type: 'Credit' })).category).toBe('funding');
  });

  it('marks wallet<->card and wallet<->vault moves as internal', () => {
    for (const t of ['card_funding', 'card_withdrawal', 'vault_deposit', 'vault_withdrawal', 'vault_maturity']) {
      expect(classifyTransaction(tx({ type: t })).internal, t).toBe(true);
    }
    expect(classifyTransaction(tx({ type: 'transfer_out' })).internal).toBeUndefined();
  });

  it('every filterable category has a label', () => {
    for (const c of FILTERABLE_CATEGORIES) {
      expect(categoryLabel(c)).toBeTruthy();
    }
  });

  it('lists the three card domain types', () => {
    expect([...CARD_TX_TYPES]).toEqual(['card_funding', 'card_withdrawal', 'card_maintenance_fee']);
  });

  describe('unknown types', () => {
    it('falls back to the direction column when present', () => {
      expect(classifyTransaction(tx({ type: 'brand_new', direction: 'CREDIT' })).direction).toBe('in');
      expect(classifyTransaction(tx({ type: 'brand_new', direction: 'DEBIT' })).direction).toBe('out');
    });

    it('humanises the unknown type as the label', () => {
      expect(classifyTransaction(tx({ type: 'brand_new_thing', direction: 'CREDIT' })).label).toBe('Brand new thing');
    });

    it('falls back to wallet-side comparison when direction is also missing', () => {
      const credit = classifyTransaction(
        tx({ type: 'mystery', direction: null, fromWalletId: 5, toWalletId: 9 }),
        9,
      );
      expect(credit.direction).toBe('in');

      const debit = classifyTransaction(
        tx({ type: 'mystery', direction: null, fromWalletId: 9, toWalletId: 5 }),
        9,
      );
      expect(debit.direction).toBe('out');
    });

    it('defaults to out when nothing resolves it', () => {
      expect(classifyTransaction(tx({ type: 'mystery', direction: null })).direction).toBe('out');
    });
  });
});

describe('txDirection', () => {
  it('is a thin wrapper over classifyTransaction', () => {
    expect(txDirection(tx({ type: 'transfer_in' }))).toBe('in');
    expect(txDirection(tx({ type: 'airtime' }))).toBe('out');
  });
});

describe('humaniseType', () => {
  it('turns snake/kebab case into a sentence', () => {
    expect(humaniseType('transfer_out')).toBe('Transfer out');
    expect(humaniseType('bank-transfer')).toBe('Bank transfer');
  });
  it('handles null and empty', () => {
    expect(humaniseType(null)).toBe('Transaction');
    expect(humaniseType('')).toBe('Transaction');
  });
});

describe('isSettled', () => {
  it('treats completed/success/successful/delivered as settled', () => {
    for (const s of ['completed', 'success', 'successful', 'delivered', 'COMPLETED']) {
      expect(isSettled(tx({ status: s })), s).toBe(true);
    }
  });
  it('treats pending/failed/others as not settled', () => {
    for (const s of ['pending', 'processing', 'failed', 'reversed', '']) {
      expect(isSettled(tx({ status: s })), s).toBe(false);
    }
  });
});

describe('parseAmount', () => {
  it('parses numeric strings and numbers', () => {
    expect(parseAmount('1500.50')).toBe(1500.5);
    expect(parseAmount(200)).toBe(200);
  });
  it('returns 0 for null, undefined and garbage', () => {
    expect(parseAmount(null)).toBe(0);
    expect(parseAmount(undefined)).toBe(0);
    expect(parseAmount('abc')).toBe(0);
  });
});

describe('statusPresentation', () => {
  it('maps settled statuses to the success tone', () => {
    expect(statusPresentation('completed')).toEqual({ label: 'Completed', tone: 'success' });
    expect(statusPresentation('refunded')).toEqual({ label: 'Refunded', tone: 'success' });
  });
  it('maps pending/processing to the pending tone', () => {
    expect(statusPresentation('pending').tone).toBe('pending');
    expect(statusPresentation('processing').tone).toBe('pending');
  });
  it('maps failed and reversed to the destructive tone', () => {
    expect(statusPresentation('failed')).toEqual({ label: 'Failed', tone: 'destructive' });
    expect(statusPresentation('reversed')).toEqual({ label: 'Reversed', tone: 'destructive' });
  });
  it('falls back to a humanised label with a muted tone', () => {
    expect(statusPresentation('weird_state')).toEqual({ label: 'Weird state', tone: 'muted' });
    expect(statusPresentation(null).tone).toBe('muted');
  });
});

describe('monthlySummary', () => {
  it('splits inflow and outflow by resolved direction', () => {
    const rows = [
      tx({ type: 'transfer_in', amount: '500' }),
      tx({ type: 'funding', amount: '1000' }),
      tx({ type: 'transfer_out', amount: '300' }),
      tx({ type: 'airtime', amount: '200' }),
    ];
    const s = monthlySummary(rows);
    expect(s.inflow).toBe(1500);
    expect(s.outflow).toBe(500);
    expect(s.net).toBe(1000);
    expect(s.count).toBe(4);
  });

  it('uses absolute amounts and rounds to kobo', () => {
    const s = monthlySummary([tx({ type: 'transfer_in', amount: '0.1' }), tx({ type: 'transfer_in', amount: '0.2' })]);
    expect(s.inflow).toBe(0.3);
  });

  it('does not count a failed or pending transfer as money spent', () => {
    // It used to: a ₦50,000 transfer that failed showed up in "Spent".
    const s = monthlySummary([
      tx({ type: 'transfer_out', amount: '50000', status: 'failed' }),
      tx({ type: 'transfer_out', amount: '20000', status: 'pending' }),
      tx({ type: 'airtime', amount: '200' }),
    ]);
    expect(s.outflow).toBe(200);
    expect(s.count, 'the list still shows every row').toBe(3);
  });

  it('does not count saving into a vault, or funding a card, as spending', () => {
    const s = monthlySummary([
      tx({ type: 'vault_deposit', amount: '50000' }),
      tx({ type: 'card_funding', amount: '10000' }),
    ]);
    expect(s.outflow).toBe(0);
    expect(s.net).toBe(0);
  });
});

describe('filterTransactions', () => {
  const jan = tx({ id: 1, type: 'transfer_in', createdAt: '2026-01-15T10:00:00Z', note: 'salary' });
  const augTransfer = tx({ id: 2, type: 'transfer_out', createdAt: '2026-08-10T10:00:00Z', note: 'rent' });
  const augAirtime = tx({ id: 3, type: 'airtime', createdAt: '2026-08-12T10:00:00Z', note: 'MTN' });
  const rows = [jan, augTransfer, augAirtime];

  it('filters by month and year', () => {
    const out = filterTransactions(rows, { month: 7, year: 2026 });
    expect(out.map((r) => r.id)).toEqual([2, 3]);
  });

  it('drops rows with no parseable date when a period is set', () => {
    const bad = tx({ id: 9, createdAt: null });
    expect(filterTransactions([bad], { month: 7, year: 2026 })).toEqual([]);
  });

  it('filters by category, spanning multiple backend types', () => {
    const out = filterTransactions(rows, { month: 7, year: 2026, category: 'transfer' });
    expect(out.map((r) => r.id)).toEqual([2]);
  });

  it('treats category "all" as no category filter', () => {
    expect(filterTransactions(rows, { category: 'all' }).length).toBe(3);
  });

  it('searches note, type and reference case-insensitively', () => {
    expect(filterTransactions(rows, { search: 'RENT' }).map((r) => r.id)).toEqual([2]);
    expect(filterTransactions(rows, { search: 'airtime' }).map((r) => r.id)).toEqual([3]);
    const withRef = tx({ id: 4, walletTransactionReference: 'ref-xyz-123' });
    expect(filterTransactions([withRef], { search: 'xyz' }).map((r) => r.id)).toEqual([4]);
  });

  it('combines period, category and search', () => {
    const out = filterTransactions(rows, { month: 7, year: 2026, category: 'airtime', search: 'mtn' });
    expect(out.map((r) => r.id)).toEqual([3]);
  });
});

describe('groupByDay', () => {
  it('buckets by ISO day, newest day first', () => {
    const rows = [
      tx({ id: 1, createdAt: '2026-08-10T10:00:00Z' }),
      tx({ id: 2, createdAt: '2026-08-12T09:00:00Z' }),
      tx({ id: 3, createdAt: '2026-08-12T20:00:00Z' }),
    ];
    const groups = groupByDay(rows);
    expect(groups.map((g) => g.key)).toEqual(['2026-08-12', '2026-08-10']);
    expect(groups[0].rows.map((r) => r.id)).toEqual([2, 3]);
  });

  it('files undated rows under "unknown"', () => {
    const groups = groupByDay([tx({ id: 1, createdAt: null })]);
    expect(groups[0].key).toBe('unknown');
  });
});

describe('txDescription', () => {
  it('prefers the transfer note, then note, then the label', () => {
    expect(txDescription(tx({ transferNote: 'for lunch', note: 'x' }))).toBe('for lunch');
    expect(txDescription(tx({ transferNote: null, note: 'groceries' }))).toBe('groceries');
    expect(txDescription(tx({ type: 'airtime', transferNote: null, note: null }))).toBe('Airtime');
  });

  it('is no longer what titles a list row', () => {
    const row = tx({ note: 'carry buy airtime', counterpartyName: 'Ada Obi' });
    expect(txDescription(row)).toBe('carry buy airtime');
    expect(txTitle(row)).toBe('Transfer to Ada Obi');
  });
});

describe('txNarration', () => {
  it('returns what the customer typed, or null', () => {
    expect(txNarration(tx({ transferNote: 'for lunch', note: 'x' }))).toBe('for lunch');
    expect(txNarration(tx({ transferNote: null, note: 'groceries' }))).toBe('groceries');
    expect(txNarration(tx({ note: null, transferNote: null }))).toBeNull();
    expect(txNarration(tx({ note: '   ', transferNote: null }))).toBeNull();
  });
});

describe('txTitle', () => {
  it('names the recipient on a debit and the sender on a credit', () => {
    expect(txTitle(tx({ type: 'transfer_out', counterpartyName: 'Ada Obi' }))).toBe('Transfer to Ada Obi');
    expect(txTitle(tx({ type: 'transfer_in', counterpartyName: 'Chidi Nwosu' }))).toBe(
      'Transfer from Chidi Nwosu',
    );
  });

  it('uses the recipient name for an external bank transfer too', () => {
    expect(txTitle(tx({ type: 'bank_transfer', counterpartyName: 'Ngozi Obi-Eze' }))).toBe(
      'Transfer to Ngozi Obi-Eze',
    );
  });

  it('ignores the narration entirely, even a long one', () => {
    expect(
      txTitle(tx({ type: 'transfer_out', note: 'carry buy airtime', counterpartyName: 'Ada Obi' })),
    ).toBe('Transfer to Ada Obi');
    expect(
      txTitle(tx({ type: 'transfer_out', transferNote: 'rent money', counterpartyName: 'Ada Obi' })),
    ).toBe('Transfer to Ada Obi');
  });

  it('falls back to the type label when no name could be resolved', () => {
    expect(txTitle(tx({ type: 'transfer_out', note: 'carry buy airtime' }))).toBe('Transfer sent');
    expect(txTitle(tx({ type: 'transfer_in', note: 'from mum' }))).toBe('Transfer received');
    expect(txTitle(tx({ type: 'transfer_out', counterpartyName: '   ' }))).toBe('Transfer sent');
    expect(txTitle(tx({ type: 'transfer_out', counterpartyName: null }))).toBe('Transfer sent');
  });

  it('leaves non-transfer rows titled by their type', () => {
    expect(txTitle(tx({ type: 'airtime', note: 'top up' }))).toBe('Airtime');
    expect(txTitle(tx({ type: 'funding', note: 'salary' }))).toBe('Money added');
  });

  it('does not say "Transfer" for a named counterparty on a non-transfer row', () => {
    const title = txTitle(tx({ type: 'airtime', counterpartyName: 'Ada Obi' }));
    expect(title).toBe('Ada Obi');
    expect(title).not.toMatch(/transfer/i);
  });

  it('is never empty for any row shape', () => {
    for (const t of [undefined, null, '', 'unknown_future_type', 'transfer_out', 'card_funding']) {
      const title = txTitle(tx({ type: t as any, note: null, transferNote: null }));
      expect(title.length, String(t)).toBeGreaterThan(0);
    }
  });
});

describe('txSubtitle', () => {
  it('is the date and the category, in words', () => {
    expect(txSubtitle(tx({ type: 'transfer_out' }), '10 Aug')).toBe('10 Aug · Transfers');
    expect(txSubtitle(tx({ type: 'airtime' }), '10 Aug')).toBe('10 Aug · Airtime');
  });

  it('takes the formatted date from the caller rather than formatting one', () => {
    expect(txSubtitle(tx({}), 'Yesterday')).toContain('Yesterday');
  });
});

describe('transactionTimeline', () => {
  it('marks Processing as reached — and active — while the provider holds it', () => {
    const steps = transactionTimeline('processing');
    expect(steps[1].done).toBe(true);
    expect(steps[1].active).toBe(true);
    expect(steps[2].done).toBe(false);
  });

  it('leaves Processing unreached while the transaction is only queued', () => {
    const steps = transactionTimeline('pending');
    expect(steps[1].done).toBe(false);
    expect(steps[1].active).toBeFalsy();
  });

  it('distinguishes pending from processing at all', () => {
    expect(transactionTimeline('pending')[1].done).not.toBe(
      transactionTimeline('processing')[1].done,
    );
  });

  it.each(['completed', 'success', 'successful', 'delivered'])(
    'completes every step for %s',
    (status) => {
      const steps = transactionTimeline(status);
      expect(steps.every((s) => s.done)).toBe(true);
      expect(steps[2].label).toBe('Completed');
      expect(steps[1].active).toBe(false);
    },
  );

  it.each(['failed', 'reversed'])('shows %s as a reached failure, not a gap', (status) => {
    const steps = transactionTimeline(status);
    expect(steps[1].done).toBe(true);
    expect(steps[2].done).toBe(true);
    expect(steps[2].label).toBe('Failed');
  });

  it('names a refund as a refund rather than as completed', () => {
    const steps = transactionTimeline('refunded');
    expect(steps[2].label).toBe('Refunded');
    expect(steps.every((s) => s.done)).toBe(true);
  });

  it('never claims progress for an unknown status', () => {
    for (const status of ['', null, undefined, 'something_new']) {
      const steps = transactionTimeline(status as any);
      expect(steps[0].done).toBe(true);
      expect(steps[1].done).toBe(false);
      expect(steps[2].done).toBe(false);
    }
  });

  it('always returns exactly three steps starting at Created', () => {
    for (const status of ['pending', 'processing', 'completed', 'failed', 'refunded', 'weird']) {
      const steps = transactionTimeline(status);
      expect(steps).toHaveLength(3);
      expect(steps[0]).toEqual({ label: 'Created', done: true });
    }
  });
});

describe('categoryVisual', () => {
  it('gives every category its own icon and tone', () => {
    for (const category of FILTERABLE_CATEGORIES) {
      const visual = categoryVisual(category);
      expect(visual, `no visual for ${category}`).toBeTruthy();
      expect(typeof visual.icon).toBe('string');
      expect(visual.icon.trim().length, `empty icon for ${category}`).toBeGreaterThan(0);
      expect(['primary', 'success', 'warning', 'muted']).toContain(visual.tone);
    }
  });

  it('uses the noun for the category, not a direction arrow', () => {
    expect(categoryVisual('airtime').icon).toBe('smartphone');
    expect(categoryVisual('data').icon).toBe('wifi');
    expect(categoryVisual('electricity').icon).toBe('zap');
    expect(categoryVisual('cable').icon).toBe('tv');
    expect(categoryVisual('subscription').icon).toBe('repeat');
  });

  it('does not paint every row the same colour', () => {
    const tones = new Set(FILTERABLE_CATEGORIES.map((c) => categoryVisual(c).tone));
    expect(tones.size).toBeGreaterThan(1);
  });

  it('marks money coming back differently from money going out', () => {
    expect(categoryVisual('refund').tone).toBe('success');
    expect(categoryVisual('funding').tone).toBe('success');
    expect(categoryVisual('fees').tone).toBe('warning');
  });

  it('falls back rather than returning undefined for an unknown category', () => {
    const unknown = categoryVisual('some_category_added_next_year');
    expect(unknown).toEqual(categoryVisual('other'));
    expect(unknown.icon).toBe('more-horizontal');
  });
});

describe('transaction search matches what the row shows', () => {
  const tx = {
    id: 1,
    type: 'TRANSFER_OUT',
    amount: '1200',
    status: 'SUCCESS',
    createdAt: '2026-10-28T10:00:00.000Z',
    counterpartyName: 'Dan Ola',
    senderWalletId: 7,
  } as any;

  it('finds a payment by the recipient name', () => {
    expect(matchesTransactionSearch(tx, 'dan', 7)).toBe(true);
    expect(matchesTransactionSearch(tx, 'OLA', 7)).toBe(true);
  });

  it('finds it by amount, with or without the thousands comma', () => {
    expect(matchesTransactionSearch(tx, '1200', 7)).toBe(true);
    expect(matchesTransactionSearch(tx, '1,200', 7)).toBe(true);
  });

  it('does not match unrelated text, and an empty query matches everything', () => {
    expect(matchesTransactionSearch(tx, 'electricity', 7)).toBe(false);
    expect(matchesTransactionSearch(tx, '   ', 7)).toBe(true);
  });

  it('is what filterTransactions uses', () => {
    expect(filterTransactions([tx], { search: 'dan', myWalletId: 7 })).toHaveLength(1);
    expect(filterTransactions([tx], { search: 'zzz', myWalletId: 7 })).toHaveLength(0);
  });
});
