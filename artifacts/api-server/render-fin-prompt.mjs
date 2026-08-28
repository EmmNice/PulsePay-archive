/**
 * Print the system prompt Fin actually receives, so it can be READ.
 *
 * The statement of account taught this lesson expensively: the defects that mattered were
 * invisible in the code and obvious the moment the artefact was rendered and looked at. A
 * prompt is the same kind of artefact. Every test in `src/fin/__tests__` asserts that a
 * particular sentence is present; none of them can tell you the assembled result is
 * coherent, or that two sections contradict each other, or that the figures a customer
 * would ask about are buried under ones they would not.
 *
 *   pnpm --filter @workspace/api-server run preview:fin-prompt
 *
 * The data is invented and no database is read. It is shaped to look like a real Nigerian
 * customer's month — a salary in, rent out, airtime to MTN, a DStv renewal, a Netflix
 * standing order — so that what comes out is comparable with what a customer would see.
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

  // Money sent to a person, irregularly — must NOT become a recurring bill.
  debit(3, 5000, 'transfer_out', 'Transfer to user', 'FATAI GANIU'),
  debit(19, 45000, 'transfer_out', 'lunch and taxi', 'FATAI GANIU'),

  // Internal movements: must never be counted as spending.
  debit(8, 50000, 'card_funding', 'Card funding'),
  debit(15, 100000, 'vault_deposit', 'Deposit to vault: Rent 2027'),

  // A pending row, to check Fin reports it as pending.
  { amount: '30000', type: 'bank_transfer', direction: 'DEBIT', status: 'processing', createdAt: ago(1), note: 'Bank transfer to ADAEZE OKONKWO (0987654321) — school fees', counterparty: 'ADAEZE OKONKWO · Opay' },
];

const commitments = upcomingCommitments(
  [
    { name: 'Netflix', amount: '7500', frequency: 'monthly', nextPaymentDate: ahead(3), status: 'ACTIVE' },
    { name: 'Gym membership', amount: '25000', frequency: 'monthly', nextPaymentDate: ahead(-2), status: 'PAST_DUE' },
    { name: 'Old streaming', amount: '4000', frequency: 'monthly', nextPaymentDate: ahead(9), status: 'CANCELLED' },
  ],
  NOW,
);

// Most recent first, exactly as the route's `orderBy(desc(createdAt))` delivers them.
transactions.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

const context = buildFinancialContext({
  balance: '243500.00',
  currency: 'NGN',
  periodLabel: 'July to date',
  transactions,
  recentLimit: 40,
  now: NOW,
  commitments,
  vaultBalance: 100000,
});

const prompt = buildFinSystemPrompt(context);
process.stdout.write(prompt);
process.stdout.write('\n');
process.stderr.write(
  `\n[preview] ${prompt.length} characters, roughly ${Math.round(prompt.length / 4)} tokens\n`,
);
process.exit(0);
