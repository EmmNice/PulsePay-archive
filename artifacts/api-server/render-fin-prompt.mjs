/**
 * Print the assembled system prompt Fin receives, so it can be read for coherence and
 * contradictions, which the sentence-level tests in `src/fin/__tests__` cannot catch.
 *
 *   pnpm --filter @workspace/api-server run preview:fin-prompt
 *
 * The data is invented and no database is read. It models a typical Nigerian customer's month.
 */
process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:5432/unused';

const { buildFinancialContext } = await import('./src/ai/finContext.ts');
const { buildFinSystemPrompt } = await import('./src/ai/prompts/fin.ts');
const { upcomingCommitments } = await import('./src/fin/recurring.ts');

const NOW = new Date('2026-08-28T18:20:00Z');
const DAY = 86_400_000;
const ago = (days) => new Date(NOW.getTime() - days * DAY);
const ahead = (days) => new Date(NOW.getTime() + days * DAY);

const debit = (days, amount, type, note, counterparty = null) => ({
  amount: String(amount),
  type,
  direction: 'DEBIT',
  status: 'completed',
  createdAt: ago(days),
  note,
  counterparty,
});

const transactions = [
  // Salary, twice, so "last month" has income to compare against.
  { amount: '620000', type: 'transfer_in', direction: 'CREDIT', status: 'completed', createdAt: ago(58), note: 'Salary August', counterparty: 'ENICE TECHNOLOGIES LTD' },
  { amount: '620000', type: 'transfer_in', direction: 'CREDIT', status: 'completed', createdAt: ago(27), note: 'Salary September', counterparty: 'ENICE TECHNOLOGIES LTD' },

  // Rent: three months, same payee, same amount. Should be detected as monthly.
  debit(88, 180000, 'bank_transfer', 'Bank transfer to CHIDI NWANKWO (0123456789) — rent', 'CHIDI NWANKWO · GTBank'),
  debit(58, 180000, 'bank_transfer', 'Bank transfer to CHIDI NWANKWO (0123456789) — rent', 'CHIDI NWANKWO · GTBank'),
  debit(28, 180000, 'bank_transfer', 'Bank transfer to CHIDI NWANKWO (0123456789) — rent', 'CHIDI NWANKWO · GTBank'),

  // Airtime, often, to one network.
  ...[2, 5, 9, 13, 17, 21, 25, 30, 34].map((d) =>
    debit(d, 1000, 'airtime', 'Airtime top-up (MTN) for 07076115021'),
  ),
  // Data.
  ...[4, 12, 20, 29].map((d) =>
    debit(d, 2500, 'data', 'Data bundle (MTN 10GB · 30 days) for 07076115021'),
  ),
  // Bills.
  debit(7, 12000, 'electricity', 'Electricity Bill (AEDC) for Meter: 04123456789. Token: 1234-5678'),
  debit(11, 9500, 'cable', 'DSTV (Compact Plus) for IUC: 7012345678'),
  debit(6, 150, 'utility_convenience_fee', 'Convenience fee'),

  // Irregular money sent to a person, which must not become a recurring bill.
  debit(3, 5000, 'transfer_out', 'Transfer to user', 'FATAI GANIU'),
  debit(19, 45000, 'transfer_out', 'lunch and taxi', 'FATAI GANIU'),

  // Internal movements, which must never count as spending.
  debit(8, 50000, 'card_funding', 'Card funding'),
  debit(15, 100000, 'vault_deposit', 'Deposit to vault: Rent 2027'),

  // A pending row, to check Fin reports it as pending.
  { amount: '30000', type: 'bank_transfer', direction: 'DEBIT', status: 'processing', createdAt: ago(1), note: 'Bank transfer to ADAEZE OKONKWO (0987654321) — school fees', counterparty: 'ADAEZE OKONKWO · Opay' },
];

const commitments = upcomingCommitments(
  [
    { name: 'DStv', amount: '7500', frequency: 'monthly', nextPaymentDate: ahead(3), status: 'ACTIVE' },
    { name: 'Gym membership', amount: '25000', frequency: 'monthly', nextPaymentDate: ahead(-2), status: 'PAST_DUE' },
    { name: 'Old streaming', amount: '4000', frequency: 'monthly', nextPaymentDate: ahead(9), status: 'CANCELLED' },
  ],
  NOW,
);

// Most recent first, exactly as the route's `orderBy(desc(createdAt))` delivers them.
transactions.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

// Budgets, goals and memory are passed as computed progress, as the route does, because computing
// them needs a database.
const budgets = [
  { id: 1, category: 'transfers', label: 'Transfers', limit: 500000, spent: 620000, remaining: -120000, share: 1.24, state: 'over', daysLeftInMonth: 3 },
  { id: 2, category: 'airtime', label: 'Airtime', limit: 10000, spent: 9000, remaining: 1000, share: 0.9, state: 'approaching', daysLeftInMonth: 3 },
  { id: 3, category: 'cable', label: 'Cable TV', limit: 20000, spent: 9500, remaining: 10500, share: 0.475, state: 'under', daysLeftInMonth: 3 },
];

const goals = [
  {
    id: 1, name: 'Rent 2027', target: 2000000, targetDate: '2027-07-01', vaultId: 7,
    achievedAt: null, saved: 100000, remaining: 1900000, share: 0.05, linkBroken: false,
    monthsRemaining: 10,
    plan: { target: 2000000, alreadySaved: 100000, remaining: 1900000, months: 10, perMonth: 190000, perWeek: 43846, perDay: 6247, fitsCurrentSurplus: false, monthlySurplus: 120000, shortfallPerMonth: 70000 },
  },
  {
    id: 2, name: 'New laptop', target: 900000, targetDate: null, vaultId: null,
    achievedAt: null, saved: null, remaining: null, share: null, linkBroken: false,
    monthsRemaining: null, plan: null,
  },
];

const memory = [
  { kind: 'monthly_income', label: 'Monthly income', value: 900000, updatedAt: NOW.toISOString() },
  { kind: 'priority', label: 'What you are working towards', value: 'school fees in January', updatedAt: NOW.toISOString() },
];

/*
 * Fees, Vault and Auto Fund configuration, subscriptions and balance reconciliation, built with the
 * same services the route uses. The Auto Fund schedule (₦10,000 on Mondays) differs from its
 * history (₦5,000 on Fridays), so the prompt should make clear which one Fin quotes.
 */
const { buildFeeWindow, buildTransferFeeWindow } = await import('./src/fin/fees.ts');
const { buildVaultsContext } = await import('./src/fin/vaultContext.ts');
const { buildSubscriptionsContext } = await import('./src/fin/subscriptionContext.ts');
const { buildBalanceReconciliation, buildDailyBalanceChanges } = await import(
  './src/fin/balanceChange.ts'
);
const { namedPeriods, lagosDateString, startOfNextLagosMonth } = await import(
  './src/ai/finPeriods.ts'
);

const periods = namedPeriods(NOW);
const inWindow = (from, to) => transactions.filter((t) => t.createdAt >= from && t.createdAt < to);
const dayLabel = (w) => ({
  label: w.label,
  from: lagosDateString(w.from),
  to: lagosDateString(new Date(w.to.getTime() - 1)),
});

const fees = {
  windows: [periods.thisMonth, periods.lastMonth].map((w) =>
    buildFeeWindow({ ...dayLabel(w), transactions: inWindow(w.from, w.to) }),
  ),
  transferFees: [
    buildTransferFeeWindow({
      ...dayLabel(periods.thisMonth),
      transfers: [
        { fee: '26.88', status: 'completed', createdAt: ago(3) },
        { fee: '26.88', status: 'completed', createdAt: ago(19) },
        { fee: '26.88', status: 'failed', createdAt: ago(20) },
      ],
    }),
  ],
};

const vaults = buildVaultsContext({
  vaults: [
    { id: 7, name: 'Rent 2027', targetAmount: '2000000.00', savedAmount: '100000.00', interestRate: '7.00', createdAt: ago(120), isLocked: true, lockUntil: ahead(300) },
    { id: 8, name: 'Emergency fund', targetAmount: '300000.00', savedAmount: '45000.00', interestRate: '7.00', createdAt: ago(60) },
  ],
  schedules: [
    // Current: ₦10,000 every Monday at 09:00.
    { id: 1, vaultId: 7, amountKobo: 1_000_000, frequency: 'weekly', executionDay: 1, executionHour: 9, executionMinute: 0, startDate: ago(90), status: 'active', nextRunAt: ahead(5), lastRunAt: ago(2) },
    // A vault with no schedule at all is the other case worth reading.
  ],
  occurrences: [
    // History from before the change: ₦5,000, on Fridays.
    { vaultId: 7, scheduledFor: ago(9), amountKobo: 500_000, status: 'funded' },
    { vaultId: 7, scheduledFor: ago(16), amountKobo: 500_000, status: 'funded' },
    { vaultId: 7, scheduledFor: ago(23), amountKobo: 500_000, status: 'insufficient_funds' },
    { vaultId: 7, scheduledFor: ago(2), amountKobo: 1_000_000, status: 'funded' },
  ],
  now: NOW,
});

const recurringPayments = buildSubscriptionsContext({
  subscriptions: [
    { name: 'DStv', amount: '7500', frequency: 'monthly', nextPaymentDate: ahead(3), status: 'ACTIVE', isActive: true, createdAt: ago(200) },
    { name: 'Gym membership', amount: '25000', frequency: 'monthly', nextPaymentDate: ago(2), status: 'PAST_DUE', isActive: true, createdAt: ago(300) },
    { name: 'Old streaming', amount: '4000', frequency: 'monthly', nextPaymentDate: ahead(9), status: 'CANCELLED', isActive: false, createdAt: ago(400) },
    { name: 'Meal kit', amount: '18000', frequency: 'weekly', nextPaymentDate: ahead(1), status: 'PAUSED', isActive: false, pausedAt: ago(12), createdAt: ago(150) },
    { name: 'Cloud storage', amount: '3200', frequency: 'monthly', nextPaymentDate: ahead(6), status: 'SUSPENDED', isActive: false, createdAt: ago(500) },
  ],
  now: NOW,
  monthEnd: startOfNextLagosMonth(NOW),
});

// End-of-day balances, newest first, as dailyClosingBalances returns them.
const dailyBalances = [
  { date: lagosDateString(ago(1)), closing: 273500 },
  { date: lagosDateString(ago(2)), closing: 281000 },
  { date: lagosDateString(ago(3)), closing: 288000 },
];

// Leaves part of the fall unexplained, to show the unexplained-remainder wording.
const balanceChange = buildBalanceReconciliation({
  fromLabel: `at the end of ${dailyBalances[0].date}`,
  fromBalance: dailyBalances[0].closing,
  toLabel: 'now',
  toBalance: 243500,
  transactions: inWindow(new Date(NOW.getTime() - DAY), new Date(NOW.getTime() + 1)),
});

const dailyChanges = buildDailyBalanceChanges({
  dailyBalances,
  transactions,
  dayOf: lagosDateString,
});

const context = buildFinancialContext({
  balance: '243500.00',
  currency: 'NGN',
  periodLabel: 'July to date',
  transactions,
  recentLimit: 40,
  now: NOW,
  commitments,
  vaultBalance: 145000,
  budgets,
  goals,
  memory,
  dailyBalances,
  fees,
  vaults,
  recurringPayments,
  balanceChange,
  dailyChanges,
});

const prompt = buildFinSystemPrompt(context);
process.stdout.write(prompt);
process.stdout.write('\n');
process.stderr.write(
  `\n[preview] ${prompt.length} characters, roughly ${Math.round(prompt.length / 4)} tokens\n`,
);
process.exit(0);
