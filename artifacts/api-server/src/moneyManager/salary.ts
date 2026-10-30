/**
 * Salary rules: recognising a salary credit and working out how it is split.
 *
 * Everything here is pure arithmetic on plain values, so it can be tested without a database.
 * Money is handled in kobo (integers) so a split never loses or invents a kobo through rounding.
 */

export type SalaryDestination = "vault" | "set_aside";
export type SalaryRuleMode = "percent" | "fixed";

export interface SalaryRule {
  id: number;
  label: string;
  destination: SalaryDestination;
  vaultId: number | null;
  mode: SalaryRuleMode;
  /** A percentage (0–100) or a naira amount, depending on `mode`. */
  value: number;
  position: number;
}

export interface SalaryPlan {
  employerName: string | null;
  expectedAmount: number;
  expectedDay: number;
}

export interface PlannedSplit {
  ruleId: number;
  label: string;
  destination: SalaryDestination;
  vaultId: number | null;
  amount: number;
  /** True when the rule asked for more than was left of the salary, so it got less. */
  reduced: boolean;
}

export interface SplitPlan {
  splits: PlannedSplit[];
  /** What stays in the wallet to spend after every rule. */
  remaining: number;
}

export const MAX_SALARY_RULES = 8;
export const MIN_SALARY_AMOUNT = 1_000;

export const toKobo = (naira: number): number => Math.round(naira * 100);
export const fromKobo = (kobo: number): number => kobo / 100;

/**
 * Split one salary across the rules, in order.
 *
 * Percentages are of the full salary, not of what is left, which is how people describe them
 * ("20% to savings, 10% to rent"). Each rule is capped at what remains, so the total can never
 * exceed the salary.
 */
export function planSplits(salary: number, rules: readonly SalaryRule[]): SplitPlan {
  const salaryKobo = Math.max(0, toKobo(salary));
  let left = salaryKobo;
  const splits: PlannedSplit[] = [];

  for (const rule of [...rules].sort((a, b) => a.position - b.position || a.id - b.id)) {
    const wanted =
      rule.mode === "percent"
        ? Math.floor((salaryKobo * rule.value) / 100)
        : toKobo(rule.value);
    const amount = Math.min(Math.max(0, wanted), left);
    left -= amount;
    splits.push({
      ruleId: rule.id,
      label: rule.label,
      destination: rule.destination,
      vaultId: rule.vaultId,
      amount: fromKobo(amount),
      reduced: amount < wanted,
    });
  }

  return { splits, remaining: fromKobo(left) };
}

export type RuleInput = Omit<SalaryRule, "id" | "position"> & { id?: number };

/** Checks a plan before it is saved. Returns a message for the customer, or null when it is fine. */
export function validatePlan(plan: SalaryPlan, rules: readonly RuleInput[]): string | null {
  if (!Number.isFinite(plan.expectedAmount) || plan.expectedAmount < MIN_SALARY_AMOUNT) {
    return `Enter your usual salary amount (at least ₦${MIN_SALARY_AMOUNT.toLocaleString("en-NG")}).`;
  }
  if (plan.expectedAmount > 100_000_000) return "That salary is larger than this account supports.";
  if (!Number.isInteger(plan.expectedDay) || plan.expectedDay < 1 || plan.expectedDay > 31) {
    return "Choose the day of the month your salary usually arrives.";
  }
  if ((plan.employerName ?? "").length > 80) return "The employer name is too long.";
  if (rules.length > MAX_SALARY_RULES) return `You can have up to ${MAX_SALARY_RULES} splits.`;

  let percentTotal = 0;
  let fixedTotal = 0;
  for (const r of rules) {
    const label = String(r.label ?? "").trim();
    if (!label || label.length > 40) return "Give each split a short name.";
    if (!Number.isFinite(r.value) || r.value <= 0) return `Enter an amount for ${label}.`;
    if (r.destination === "vault" && !r.vaultId) return `Choose which Vault ${label} goes into.`;
    if (r.mode === "percent") {
      if (r.value > 100) return `${label} cannot be more than 100%.`;
      percentTotal += r.value;
    } else {
      fixedTotal += r.value;
    }
  }
  if (percentTotal > 100) return "Your percentages add up to more than 100%.";
  const committed = (plan.expectedAmount * percentTotal) / 100 + fixedTotal;
  if (committed > plan.expectedAmount + 0.001) {
    return "Your splits add up to more than your salary.";
  }
  return null;
}

/* ── Recognising a salary ─────────────────────────────────────────────────────────────────── */

export interface IncomingCredit {
  transactionId: number;
  amount: number;
  receivedAt: Date;
  payerName: string | null;
}

/** How far either side of the expected day a salary may land and still be recognised. */
export const SALARY_DAY_TOLERANCE = 5;
/** A salary may come in lower (deductions) or higher (bonus) than usual by this much. */
export const SALARY_AMOUNT_LOWER = 0.7;
export const SALARY_AMOUNT_UPPER = 1.5;

/** Day of month in Lagos (UTC+1, no daylight saving). */
export function lagosDayOfMonth(at: Date): { day: number; daysInMonth: number } {
  const shifted = new Date(at.getTime() + 60 * 60_000);
  const daysInMonth = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 0)).getUTCDate();
  return { day: shifted.getUTCDate(), daysInMonth };
}

/** Distance in days between two days of the month, wrapping across month ends. */
export function dayDistance(day: number, expected: number, daysInMonth: number): number {
  const target = Math.min(expected, daysInMonth);
  const direct = Math.abs(day - target);
  return Math.min(direct, daysInMonth - direct);
}

export function normaliseName(name: string | null | undefined): string {
  return String(name ?? "")
    .toLowerCase()
    .replace(/\b(ltd|limited|plc|nig|nigeria|enterprises?|company|co|inc|llc)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Whether every word of the employer name the customer gave appears in the payer's name. */
export function payerMatches(employerName: string | null, payerName: string | null): boolean {
  const wanted = normaliseName(employerName).split(" ").filter(Boolean);
  if (!wanted.length) return true;
  const payer = ` ${normaliseName(payerName)} `;
  return wanted.every((w) => payer.includes(` ${w} `));
}

export function isSalaryCredit(plan: SalaryPlan, credit: IncomingCredit): boolean {
  if (credit.amount < plan.expectedAmount * SALARY_AMOUNT_LOWER) return false;
  if (credit.amount > plan.expectedAmount * SALARY_AMOUNT_UPPER) return false;
  if (!payerMatches(plan.employerName, credit.payerName)) return false;
  const { day, daysInMonth } = lagosDayOfMonth(credit.receivedAt);
  return dayDistance(day, plan.expectedDay, daysInMonth) <= SALARY_DAY_TOLERANCE;
}

/** Of several credits in the same pay window, the salary is the largest one that matches. */
export function pickSalaryCredit(plan: SalaryPlan, credits: readonly IncomingCredit[]): IncomingCredit | null {
  let best: IncomingCredit | null = null;
  for (const c of credits) {
    if (!isSalaryCredit(plan, c)) continue;
    if (!best || c.amount > best.amount) best = c;
  }
  return best;
}

export interface SalaryCandidate {
  payerName: string;
  typicalAmount: number;
  typicalDay: number;
  monthsSeen: number;
}

const median = (values: number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/**
 * Suggest what looks like a salary from past credits: the same payer, in at least two different
 * months, for a similar amount. Only a suggestion; nothing is set up until the customer saves a plan.
 */
export function detectSalaryCandidates(credits: readonly IncomingCredit[], minAmount = 20_000): SalaryCandidate[] {
  const byPayer = new Map<string, { name: string; rows: IncomingCredit[] }>();
  for (const c of credits) {
    const key = normaliseName(c.payerName);
    if (!key || c.amount < minAmount) continue;
    const entry = byPayer.get(key) ?? { name: String(c.payerName).trim(), rows: [] };
    entry.rows.push(c);
    byPayer.set(key, entry);
  }

  const out: SalaryCandidate[] = [];
  for (const { name, rows } of byPayer.values()) {
    const months = new Set(rows.map((r) => r.receivedAt.toISOString().slice(0, 7)));
    if (months.size < 2) continue;
    const typical = median(rows.map((r) => r.amount));
    const steady = rows.filter((r) => Math.abs(r.amount - typical) <= typical * 0.2);
    if (steady.length < 2) continue;
    out.push({
      payerName: name,
      typicalAmount: Math.round(typical * 100) / 100,
      typicalDay: Math.round(median(steady.map((r) => lagosDayOfMonth(r.receivedAt).day))),
      monthsSeen: months.size,
    });
  }
  return out.sort((a, b) => b.typicalAmount - a.typicalAmount).slice(0, 3);
}

/** The next date the salary is due, on or after `now`, in Lagos time. */
export function nextPayday(expectedDay: number, now: Date): Date {
  const lagos = new Date(now.getTime() + 60 * 60_000);
  let year = lagos.getUTCFullYear();
  let month = lagos.getUTCMonth();
  for (let i = 0; i < 2; i++) {
    const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const day = Math.min(expectedDay, last);
    const due = new Date(Date.UTC(year, month, day) - 60 * 60_000);
    if (due.getTime() + 86_400_000 > now.getTime()) return due;
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return new Date(Date.UTC(year, month, Math.min(expectedDay, 28)) - 60 * 60_000);
}

/**
 * The next payday the customer is waiting for. Once this cycle's salary has arrived, that is next
 * month's, not today's: looking from 20 days after the last salary skips the payday just paid.
 */
export function upcomingPayday(expectedDay: number, now: Date, lastSalaryAt: Date | null): Date {
  const from = lastSalaryAt ? new Date(Math.max(now.getTime(), lastSalaryAt.getTime() + 20 * 86_400_000)) : now;
  return nextPayday(expectedDay, from);
}

