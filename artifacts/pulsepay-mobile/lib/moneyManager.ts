/**
 * Money Manager on the phone: the shapes the server returns, and the small calculations the screens
 * need for charts and labels. Every figure shown comes from the server; nothing here invents data.
 *
 * Kept free of React Native imports so it can be unit-tested.
 */
import { currentLagosMonth, formatYmd, lagosMonthWindow, lagosToday, lagosYmd, shiftMonth } from '@workspace/statement-period';

export const MM_KEYS = {
  overview: ['money-manager', 'overview'] as const,
  analytics: (from: string, to: string) => ['money-manager', 'analytics', from, to] as const,
  drill: (from: string, to: string, category: string | null, bucket: string | null) =>
    ['money-manager', 'drill', from, to, category, bucket] as const,
  bills: ['money-manager', 'bills'] as const,
  categories: ['money-manager', 'categories'] as const,
  all: ['money-manager'] as const,
};

export type SalaryDestination = 'vault' | 'set_aside';
export type SalaryMode = 'percent' | 'fixed';

export interface SalaryRule {
  id?: number;
  label: string;
  destination: SalaryDestination;
  vaultId: number | null;
  mode: SalaryMode;
  value: number;
}

export interface SalaryPlan {
  id: number;
  employerName: string | null;
  expectedAmount: number;
  expectedDay: number;
  autoAllocate: boolean;
  authorisedAt: string | null;
  rules: Required<SalaryRule>[];
}

export interface PlannedSplit {
  ruleId: number;
  label: string;
  destination: SalaryDestination;
  vaultId: number | null;
  amount: number;
  reduced: boolean;
}

export interface SalaryEvent {
  id: number;
  amount: number;
  payerName: string | null;
  receivedAt: string;
  status: 'detected' | 'allocated' | 'partial' | 'failed' | 'not_authorised';
  note: string | null;
  allocations: Array<{ label: string; destination: string; amount: number; status: string }>;
}

export interface Bill {
  id: number;
  name: string;
  category: string;
  categoryLabel?: string;
  amount: number;
  frequency: 'weekly' | 'monthly' | 'quarterly' | 'yearly';
  nextDueDate: string;
  remindDays: number;
  lastPaidAt: string | null;
  isActive: boolean;
  state?: 'overdue' | 'due_today' | 'due_soon' | 'upcoming';
}

export interface BudgetStatus {
  key: string;
  label: string;
  limit: number;
  spent: number;
  state: 'under' | 'approaching' | 'over';
}

export interface CustomCategory {
  id: number;
  name: string;
  matchTerms: string[];
  monthlyLimit: number | null;
  spent?: number;
}

export interface Insight {
  kind: 'over_budget' | 'near_budget' | 'category_up' | 'unusual_expense' | 'fees' | 'save_opportunity';
  title: string;
  body: string;
  amount: number;
  category?: string;
  transactionId?: number;
}

export interface SafeToSpend {
  balance: number;
  safeToSpend: number;
  perDay: number;
  daysLeft: number;
  windowEnds: string;
  windowEndsAtPayday: boolean;
  reserved: { bills: number; subscriptions: number; savings: number; setAside: number; total: number };
  shortfall: number;
  obligations: Array<{ label: string; amount: number; dueDate: string; kind: 'bill' | 'subscription' | 'savings' }>;
}

export interface Overview {
  asOf: string;
  balance: number;
  safeToSpend: SafeToSpend;
  month: {
    label: string;
    moneyIn: number;
    moneyOut: number;
    lastMonthLabel: string;
    lastMonthOut: number;
    topCategories: Array<{ key: string; label: string; total: number }>;
  };
  salary: {
    plan: SalaryPlan | null;
    nextPayday: string | null;
    preview: { splits: PlannedSplit[]; remaining: number } | null;
    events: SalaryEvent[];
    candidates: Array<{ payerName: string; typicalAmount: number; typicalDay: number; monthsSeen: number }>;
  };
  budgets: BudgetStatus[];
  customCategories: CustomCategory[];
  bills: Bill[];
  goals: Array<{ id: number; name: string; target: number; saved: number | null; share: number | null; targetDate: string | null }>;
  vaults: Array<{ id: number; name: string; saved: number; target: number; locked: boolean }>;
  insights: Insight[];
}

export interface SeriesPoint {
  key: string;
  moneyIn: number;
  moneyOut: number;
  net: number;
  cumulative: number;
}

export interface Analytics {
  from: string;
  to: string;
  granularity: 'day' | 'month';
  totals: { moneyIn: number; moneyOut: number; net: number; transactionCount: number };
  series: SeriesPoint[];
  categories: Array<{ key: string; label: string; total: number; count: number; share: number }>;
  customCategories: Array<{ id: number; name: string; spent: number; count: number; limit: number | null }>;
  topPayees: Array<{ name: string; total: number; count: number }>;
}

export interface DrillRow {
  id: number;
  date: string;
  amount: number;
  direction: 'in' | 'out';
  label: string;
  description: string;
  payee: string | null;
}

/* ── Date ranges for the analytics screen ─────────────────────────────────────────────────── */

export type RangeId = 'this_month' | 'last_month' | 'three_months' | 'six_months';

export const RANGES: ReadonlyArray<{ id: RangeId; label: string }> = [
  { id: 'this_month', label: 'This month' },
  { id: 'last_month', label: 'Last month' },
  { id: 'three_months', label: '3 months' },
  { id: 'six_months', label: '6 months' },
];

/** The inclusive Lagos dates (YYYY-MM-DD) a range covers. */
export function rangeDates(id: RangeId, now: Date = new Date()): { from: string; to: string } {
  const month = currentLagosMonth(now);
  const today = formatYmd(lagosToday(now));
  const startOf = (back: number) => {
    const k = shiftMonth(month, -back);
    return lagosYmd(lagosMonthWindow(k.year, k.month).from);
  };
  if (id === 'last_month') {
    const w = lagosMonthWindow(...ym(shiftMonth(month, -1)));
    return { from: lagosYmd(w.from), to: lagosYmd(new Date(w.until.getTime() - 1)) };
  }
  if (id === 'three_months') return { from: startOf(2), to: today };
  if (id === 'six_months') return { from: startOf(5), to: today };
  return { from: startOf(0), to: today };
}

function ym(k: { year: number; month: number }): [number, number] {
  return [k.year, k.month];
}

/* ── Charts ───────────────────────────────────────────────────────────────────────────────── */

/** A round top for a chart axis: 37,400 → 40,000; 1,240,000 → 1,500,000. */
export function niceMax(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exponent = Math.floor(Math.log10(value));
  const base = 10 ** exponent;
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (value <= step * base) return step * base;
  }
  return 10 * base;
}

/** "₦40k", "₦1.5m": short labels for an axis. */
export function compactNaira(value: number): string {
  const v = Math.abs(value);
  const sign = value < 0 ? '−' : '';
  if (v >= 1_000_000) return `${sign}₦${trim(v / 1_000_000)}m`;
  if (v >= 1_000) return `${sign}₦${trim(v / 1_000)}k`;
  return `${sign}₦${Math.round(v)}`;
}

function trim(n: number): string {
  return n >= 100 ? String(Math.round(n)) : n.toFixed(1).replace(/\.0$/, '');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-10-14" → "14 Oct"; "2026-10" → "Oct". */
export function bucketLabel(key: string): string {
  const [, m, d] = key.split('-');
  const month = MONTHS[Number(m) - 1] ?? '';
  return d ? `${Number(d)} ${month}` : month;
}

/** The suffix for a day of the month: 1st, 2nd, 3rd, 11th, 25th. */
export function ordinal(n: number): string {
  if (n % 100 >= 11 && n % 100 <= 13) return 'th';
  return ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
}

/** "2026-11-25" → "25 Nov". */
export function shortDate(ymd: string): string {
  return bucketLabel(ymd);
}

/** Share of a limit used, clamped to 0..1 for drawing; the text shows the real figure. */
export function usedShare(spent: number, limit: number | null): number {
  if (!limit || limit <= 0) return 0;
  return Math.max(0, Math.min(1, spent / limit));
}

/** Within budget is the theme colour; green is kept for money arriving. */
export function budgetTone(state: BudgetStatus['state']): 'primaryFill' | 'warning' | 'destructive' {
  return state === 'over' ? 'destructive' : state === 'approaching' ? 'warning' : 'primaryFill';
}

export function billStateLabel(bill: Pick<Bill, 'state' | 'nextDueDate'>, today: string): string {
  const days = Math.round((Date.parse(`${bill.nextDueDate}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  if (days < 0) return `Overdue by ${-days} day${days === -1 ? '' : 's'}`;
  if (days === 0) return 'Due today';
  if (days === 1) return 'Due tomorrow';
  return `Due in ${days} days`;
}

export const FREQUENCY_LABEL: Record<Bill['frequency'], string> = {
  weekly: 'Every week',
  monthly: 'Every month',
  quarterly: 'Every 3 months',
  yearly: 'Every year',
};

export const BILL_CATEGORY_OPTIONS = [
  { value: 'rent', label: 'Rent' },
  { value: 'electricity', label: 'Electricity' },
  { value: 'cable', label: 'Cable TV' },
  { value: 'data', label: 'Internet and data' },
  { value: 'airtime', label: 'Airtime' },
  { value: 'school', label: 'School fees' },
  { value: 'loan', label: 'Loan repayment' },
  { value: 'insurance', label: 'Insurance' },
  { value: 'transfers', label: 'Family and dues' },
  { value: 'other', label: 'Other' },
];

/** Where "Pay now" takes a customer for each bill category: the screen that already pays it, with its own PIN. */
export function payRouteFor(category: string): string {
  switch (category) {
    case 'electricity':
      return '/electricity';
    case 'cable':
      return '/cable';
    case 'data':
      return '/data-plans';
    case 'airtime':
      return '/airtime';
    default:
      return '/(tabs)/transfer';
  }
}

export const SALARY_STATUS_LABEL: Record<SalaryEvent['status'], string> = {
  detected: 'Received',
  allocated: 'Split done',
  partial: 'Partly split',
  failed: 'Not split',
  not_authorised: 'Waiting for you',
};

/** True when the customer can split this salary by hand (with their PIN). */
export function canConfirmSalary(event: Pick<SalaryEvent, 'status'>): boolean {
  return event.status === 'not_authorised' || event.status === 'partial' || event.status === 'failed';
}

/** The split the plan would make on a salary, worked out the same way as the server (in kobo). */
export function previewSplits(salary: number, rules: readonly SalaryRule[]): { splits: Array<{ label: string; amount: number }>; remaining: number } {
  const total = Math.max(0, Math.round(salary * 100));
  let left = total;
  const splits = rules.map((r) => {
    const wanted = r.mode === 'percent' ? Math.floor((total * r.value) / 100) : Math.round(r.value * 100);
    const amount = Math.min(Math.max(0, wanted), left);
    left -= amount;
    return { label: r.label, amount: amount / 100 };
  });
  return { splits, remaining: left / 100 };
}
