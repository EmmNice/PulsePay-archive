import { and, desc, eq, gte, sql } from "drizzle-orm";
import { transactionOrigins, transactions, wallets } from "@workspace/db";

import { db } from "../db.js";
import { DatabaseStorage } from "../storage.js";
import { ensureMoneyManagerSchema } from "./schema.js";
import { parseMatchTerms, type CustomCategory, type LedgerRow } from "./analytics.js";
import { type Bill, type BillFrequency } from "./bills.js";
import { type SalaryRule, type SalaryPlan } from "./salary.js";

/** Reads and writes for Money Manager's own tables. Every query is scoped to one customer. */

export class MoneyManagerInputError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "MoneyManagerInputError";
    this.status = status;
  }
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const ymd = (v: unknown): string => {
  if (!v) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
};
const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

export async function walletFor(userId: string): Promise<{ id: number; balance: number } | null> {
  const [w] = await db.select({ id: wallets.id, balance: wallets.balance }).from(wallets).where(eq(wallets.userId, userId));
  return w ? { id: w.id, balance: num(w.balance) } : null;
}

/** The wallet's ledger since `since`, with the payer or payee name where the bank supplied one. */
export async function loadLedgerRows(walletId: number, since: Date, limit = 3000): Promise<LedgerRow[]> {
  const rows = await db
    .select({
      id: transactions.id,
      type: transactions.type,
      direction: transactions.direction,
      amount: transactions.amount,
      status: transactions.status,
      createdAt: transactions.createdAt,
      note: transactions.note,
      transferNote: transactions.transferNote,
      payee: transactionOrigins.peerName,
    })
    .from(transactions)
    .leftJoin(transactionOrigins, eq(transactionOrigins.transactionId, transactions.id))
    .where(and(DatabaseStorage.walletStatementScope(walletId), gte(transactions.createdAt, since)))
    .orderBy(desc(transactions.createdAt))
    .limit(limit);
  return rows as LedgerRow[];
}

/* ── Custom categories ────────────────────────────────────────────────────────────────────── */

export const MAX_CUSTOM_CATEGORIES = 20;

function toCategory(r: any): CustomCategory {
  return {
    id: Number(r.id),
    name: String(r.name),
    matchTerms: parseMatchTerms(r.match_terms),
    monthlyLimit: r.monthly_limit === null || r.monthly_limit === undefined ? null : num(r.monthly_limit),
  };
}

export async function listCategories(userId: string): Promise<CustomCategory[]> {
  await ensureMoneyManagerSchema();
  const r = await db.execute(sql`
    SELECT id, name, match_terms, monthly_limit FROM mm_categories WHERE user_id = ${userId} ORDER BY name
  `);
  return (r.rows as any[]).map(toCategory);
}

function checkCategory(input: { name: unknown; matchTerms: unknown; monthlyLimit: unknown }) {
  const name = String(input.name ?? "").trim();
  if (!name || name.length > 40) throw new MoneyManagerInputError("Give the category a name of up to 40 characters.");
  const terms = parseMatchTerms(Array.isArray(input.matchTerms) ? input.matchTerms.join(",") : input.matchTerms);
  if (!terms.length) {
    throw new MoneyManagerInputError("Add at least one word to match, such as a shop or person's name.");
  }
  let limit: number | null = null;
  if (input.monthlyLimit !== null && input.monthlyLimit !== undefined && input.monthlyLimit !== "") {
    limit = Number(input.monthlyLimit);
    if (!Number.isFinite(limit) || limit <= 0 || limit > 1_000_000_000) {
      throw new MoneyManagerInputError("Enter a monthly budget greater than zero, or leave it empty.");
    }
  }
  return { name, terms: terms.join(","), limit: limit === null ? null : limit.toFixed(2) };
}

export async function createCategory(
  userId: string,
  input: { name: unknown; matchTerms: unknown; monthlyLimit: unknown },
): Promise<CustomCategory> {
  const c = checkCategory(input);
  await ensureMoneyManagerSchema();
  const count = await db.execute(sql`SELECT count(*)::int AS n FROM mm_categories WHERE user_id = ${userId}`);
  if (num((count.rows as any[])[0]?.n) >= MAX_CUSTOM_CATEGORIES) {
    throw new MoneyManagerInputError(`You can have up to ${MAX_CUSTOM_CATEGORIES} categories.`);
  }
  try {
    const r = await db.execute(sql`
      INSERT INTO mm_categories (user_id, name, match_terms, monthly_limit)
      VALUES (${userId}, ${c.name}, ${c.terms}, ${c.limit})
      RETURNING id, name, match_terms, monthly_limit
    `);
    return toCategory((r.rows as any[])[0]);
  } catch (e: any) {
    if (String(e?.code ?? e?.cause?.code) === "23505") {
      throw new MoneyManagerInputError("You already have a category with that name.", 409);
    }
    throw e;
  }
}

export async function updateCategory(
  userId: string,
  id: number,
  input: { name: unknown; matchTerms: unknown; monthlyLimit: unknown },
): Promise<CustomCategory | null> {
  const c = checkCategory(input);
  await ensureMoneyManagerSchema();
  const r = await db.execute(sql`
    UPDATE mm_categories SET name = ${c.name}, match_terms = ${c.terms}, monthly_limit = ${c.limit}, updated_at = now()
    WHERE id = ${id} AND user_id = ${userId}
    RETURNING id, name, match_terms, monthly_limit
  `);
  const row = (r.rows as any[])[0];
  return row ? toCategory(row) : null;
}

export async function deleteCategory(userId: string, id: number): Promise<boolean> {
  await ensureMoneyManagerSchema();
  const r = await db.execute(sql`DELETE FROM mm_categories WHERE id = ${id} AND user_id = ${userId} RETURNING id`);
  return (r.rows as any[]).length > 0;
}

/* ── Bills ────────────────────────────────────────────────────────────────────────────────── */

export const MAX_BILLS = 40;

function toBill(r: any): Bill {
  return {
    id: Number(r.id),
    name: String(r.name),
    category: String(r.category),
    amount: num(r.amount),
    frequency: String(r.frequency) as BillFrequency,
    nextDueDate: ymd(r.next_due_date),
    remindDays: Number(r.remind_days),
    lastPaidAt: iso(r.last_paid_at),
    isActive: Boolean(r.is_active),
  };
}

export async function listBills(userId: string): Promise<Bill[]> {
  await ensureMoneyManagerSchema();
  const r = await db.execute(sql`
    SELECT id, name, category, amount, frequency, next_due_date, remind_days, last_paid_at, is_active
    FROM mm_bills WHERE user_id = ${userId} ORDER BY is_active DESC, next_due_date
  `);
  return (r.rows as any[]).map(toBill);
}

export interface BillInput {
  name: string;
  category: string;
  amount: number;
  frequency: BillFrequency;
  nextDueDate: string;
  remindDays: number;
}

export async function createBill(userId: string, b: BillInput): Promise<Bill> {
  await ensureMoneyManagerSchema();
  const count = await db.execute(sql`SELECT count(*)::int AS n FROM mm_bills WHERE user_id = ${userId}`);
  if (num((count.rows as any[])[0]?.n) >= MAX_BILLS) {
    throw new MoneyManagerInputError(`You can track up to ${MAX_BILLS} bills.`);
  }
  const r = await db.execute(sql`
    INSERT INTO mm_bills (user_id, name, category, amount, frequency, next_due_date, remind_days)
    VALUES (${userId}, ${b.name}, ${b.category}, ${b.amount.toFixed(2)}, ${b.frequency}, ${b.nextDueDate}, ${b.remindDays})
    RETURNING id, name, category, amount, frequency, next_due_date, remind_days, last_paid_at, is_active
  `);
  return toBill((r.rows as any[])[0]);
}

export async function updateBill(userId: string, id: number, b: BillInput & { isActive: boolean }): Promise<Bill | null> {
  await ensureMoneyManagerSchema();
  const r = await db.execute(sql`
    UPDATE mm_bills SET name = ${b.name}, category = ${b.category}, amount = ${b.amount.toFixed(2)},
      frequency = ${b.frequency}, next_due_date = ${b.nextDueDate}, remind_days = ${b.remindDays},
      is_active = ${b.isActive}, updated_at = now()
    WHERE id = ${id} AND user_id = ${userId}
    RETURNING id, name, category, amount, frequency, next_due_date, remind_days, last_paid_at, is_active
  `);
  const row = (r.rows as any[])[0];
  return row ? toBill(row) : null;
}

/**
 * Record a payment of the bill's current due date and move it to the next one. `expectedDue` makes
 * this safe to repeat: a second call for the same due date finds nothing to update.
 */
export async function markBillPaid(
  userId: string,
  id: number,
  expectedDue: string,
  nextDue: string,
  paidAt: Date,
): Promise<Bill | null> {
  await ensureMoneyManagerSchema();
  const r = await db.execute(sql`
    UPDATE mm_bills SET last_paid_at = ${paidAt.toISOString()}, next_due_date = ${nextDue}, updated_at = now()
    WHERE id = ${id} AND user_id = ${userId} AND next_due_date = ${expectedDue}
    RETURNING id, name, category, amount, frequency, next_due_date, remind_days, last_paid_at, is_active
  `);
  const row = (r.rows as any[])[0];
  return row ? toBill(row) : null;
}

export async function deleteBill(userId: string, id: number): Promise<boolean> {
  await ensureMoneyManagerSchema();
  const r = await db.execute(sql`DELETE FROM mm_bills WHERE id = ${id} AND user_id = ${userId} RETURNING id`);
  return (r.rows as any[]).length > 0;
}

/* ── Salary plan ──────────────────────────────────────────────────────────────────────────── */

export interface StoredSalaryPlan extends SalaryPlan {
  id: number;
  autoAllocate: boolean;
  authorisedAt: string | null;
  rules: SalaryRule[];
}

export async function getSalaryPlan(userId: string): Promise<StoredSalaryPlan | null> {
  await ensureMoneyManagerSchema();
  const p = await db.execute(sql`
    SELECT id, employer_name, expected_amount, expected_day, auto_allocate, authorised_at
    FROM mm_salary_plans WHERE user_id = ${userId}
  `);
  const row = (p.rows as any[])[0];
  if (!row) return null;
  const r = await db.execute(sql`
    SELECT id, label, destination, vault_id, mode, value, position
    FROM mm_salary_rules WHERE plan_id = ${row.id} ORDER BY position, id
  `);
  return {
    id: Number(row.id),
    employerName: row.employer_name ?? null,
    expectedAmount: num(row.expected_amount),
    expectedDay: Number(row.expected_day),
    autoAllocate: Boolean(row.auto_allocate),
    authorisedAt: iso(row.authorised_at),
    rules: (r.rows as any[]).map((x) => ({
      id: Number(x.id),
      label: String(x.label),
      destination: x.destination,
      vaultId: x.vault_id === null ? null : Number(x.vault_id),
      mode: x.mode,
      value: num(x.value),
      position: Number(x.position),
    })),
  };
}

/**
 * Save the plan and replace its rules in one transaction. Automatic splitting is recorded as
 * authorised only when the caller has verified the customer's PIN for this save.
 */
export async function saveSalaryPlan(
  userId: string,
  plan: SalaryPlan & { autoAllocate: boolean },
  rules: ReadonlyArray<Omit<SalaryRule, "id" | "position">>,
  pinVerified: boolean,
): Promise<StoredSalaryPlan> {
  await ensureMoneyManagerSchema();
  const autoAllocate = plan.autoAllocate && pinVerified;
  await db.transaction(async (tx) => {
    const saved = await tx.execute(sql`
      INSERT INTO mm_salary_plans (user_id, employer_name, expected_amount, expected_day, auto_allocate, authorised_at)
      VALUES (${userId}, ${plan.employerName}, ${plan.expectedAmount.toFixed(2)}, ${plan.expectedDay},
              ${autoAllocate}, ${autoAllocate ? new Date().toISOString() : null})
      ON CONFLICT (user_id) DO UPDATE SET
        employer_name = EXCLUDED.employer_name,
        expected_amount = EXCLUDED.expected_amount,
        expected_day = EXCLUDED.expected_day,
        auto_allocate = EXCLUDED.auto_allocate,
        authorised_at = EXCLUDED.authorised_at,
        updated_at = now()
      RETURNING id
    `);
    const planId = Number((saved.rows as any[])[0].id);
    await tx.execute(sql`DELETE FROM mm_salary_rules WHERE plan_id = ${planId}`);
    let position = 0;
    for (const r of rules) {
      await tx.execute(sql`
        INSERT INTO mm_salary_rules (plan_id, label, destination, vault_id, mode, value, position)
        VALUES (${planId}, ${r.label.trim()}, ${r.destination}, ${r.destination === "vault" ? r.vaultId : null},
                ${r.mode}, ${r.value.toFixed(2)}, ${position++})
      `);
    }
  });
  return (await getSalaryPlan(userId))!;
}

/** Turn automatic splitting off. Needs no PIN: stopping money from moving is always allowed. */
export async function pauseAutoAllocation(userId: string): Promise<void> {
  await ensureMoneyManagerSchema();
  await db.execute(sql`
    UPDATE mm_salary_plans SET auto_allocate = false, authorised_at = NULL, updated_at = now() WHERE user_id = ${userId}
  `);
}

export async function deleteSalaryPlan(userId: string): Promise<boolean> {
  await ensureMoneyManagerSchema();
  const r = await db.execute(sql`DELETE FROM mm_salary_plans WHERE user_id = ${userId} RETURNING id`);
  return (r.rows as any[]).length > 0;
}

export interface SalaryEventView {
  id: number;
  amount: number;
  payerName: string | null;
  receivedAt: string;
  status: string;
  note: string | null;
  allocations: Array<{ label: string; destination: string; amount: number; status: string }>;
}

export async function recentSalaryEvents(userId: string, limit = 6): Promise<SalaryEventView[]> {
  await ensureMoneyManagerSchema();
  const e = await db.execute(sql`
    SELECT id, amount, payer_name, received_at, status, note FROM mm_salary_events
    WHERE user_id = ${userId} ORDER BY received_at DESC LIMIT ${limit}
  `);
  const events = e.rows as any[];
  if (!events.length) return [];
  const ids = events.map((x) => Number(x.id));
  const a = await db.execute(sql`
    SELECT event_id, label, destination, amount, status FROM mm_salary_allocations
    WHERE event_id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) ORDER BY id
  `);
  const byEvent = new Map<number, SalaryEventView["allocations"]>();
  for (const row of a.rows as any[]) {
    const list = byEvent.get(Number(row.event_id)) ?? [];
    list.push({ label: row.label, destination: row.destination, amount: num(row.amount), status: row.status });
    byEvent.set(Number(row.event_id), list);
  }
  return events.map((x) => ({
    id: Number(x.id),
    amount: num(x.amount),
    payerName: x.payer_name ?? null,
    receivedAt: new Date(x.received_at).toISOString(),
    status: String(x.status),
    note: x.note ?? null,
    allocations: byEvent.get(Number(x.id)) ?? [],
  }));
}
