import { sql } from "drizzle-orm";
import { db } from "../db.js";
import { ensureFinPlanningSchema } from "./schema.js";

/**
 * Debts the customer has told Fin about. PulsePay does not lend, so these are always the customer's
 * own report, never a verified record, and Fin says so when it uses them.
 */
export interface StoredDebt {
  id: number;
  name: string;
  balance: number;
  monthlyRatePct: number;
  minimumPayment: number;
  updatedAt: string;
}

export const MAX_DEBTS = 12;

export class DebtInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DebtInputError";
  }
}

export interface DebtInput {
  name: unknown;
  balance: unknown;
  monthlyRatePct?: unknown;
  minimumPayment?: unknown;
}

export function validateDebt(input: DebtInput): { name: string; balance: number; monthlyRatePct: number; minimumPayment: number } {
  const name = String(input.name ?? "").trim();
  if (!name || name.length > 60) throw new DebtInputError("Give the debt a short name, like the lender.");
  const balance = Number(input.balance);
  if (!Number.isFinite(balance) || balance <= 0) throw new DebtInputError("Enter how much you still owe.");
  if (balance > 1_000_000_000) throw new DebtInputError("That amount is larger than this account supports.");
  const rate = input.monthlyRatePct === undefined || input.monthlyRatePct === null ? 0 : Number(input.monthlyRatePct);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw new DebtInputError("Enter the interest as a percentage per month, between 0 and 100.");
  const min = input.minimumPayment === undefined || input.minimumPayment === null ? 0 : Number(input.minimumPayment);
  if (!Number.isFinite(min) || min < 0) throw new DebtInputError("Enter the minimum monthly payment, or 0.");
  return {
    name,
    balance: Math.round(balance * 100) / 100,
    monthlyRatePct: Math.round(rate * 1000) / 1000,
    minimumPayment: Math.round(min * 100) / 100,
  };
}

function rowToDebt(r: any): StoredDebt {
  return {
    id: Number(r.id),
    name: String(r.name),
    balance: Number(r.balance),
    monthlyRatePct: Number(r.monthly_rate_pct),
    minimumPayment: Number(r.minimum_payment),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export async function listDebts(userId: string): Promise<StoredDebt[]> {
  await ensureFinPlanningSchema();
  const res = await db.execute(sql`
    SELECT id, name, balance, monthly_rate_pct, minimum_payment, updated_at
      FROM fin_debts WHERE user_id = ${userId} ORDER BY created_at, id
  `);
  return (res.rows as any[]).map(rowToDebt);
}

/** Add a debt, or update the one with the same name. */
export async function upsertDebt(userId: string, input: DebtInput): Promise<StoredDebt> {
  const d = validateDebt(input);
  await ensureFinPlanningSchema();
  const existing = await listDebts(userId);
  if (existing.length >= MAX_DEBTS && !existing.some((e) => e.name.toLowerCase() === d.name.toLowerCase())) {
    throw new DebtInputError(`You can keep up to ${MAX_DEBTS} debts here.`);
  }
  const res = await db.execute(sql`
    INSERT INTO fin_debts (user_id, name, balance, monthly_rate_pct, minimum_payment)
    VALUES (${userId}, ${d.name}, ${d.balance.toFixed(2)}, ${d.monthlyRatePct}, ${d.minimumPayment.toFixed(2)})
    ON CONFLICT (user_id, lower(name)) DO UPDATE SET
      balance = EXCLUDED.balance,
      monthly_rate_pct = EXCLUDED.monthly_rate_pct,
      minimum_payment = EXCLUDED.minimum_payment,
      updated_at = now()
    RETURNING id, name, balance, monthly_rate_pct, minimum_payment, updated_at
  `);
  return rowToDebt((res.rows as any[])[0]);
}

export async function deleteDebt(userId: string, id: number): Promise<boolean> {
  await ensureFinPlanningSchema();
  const res = await db.execute(sql`DELETE FROM fin_debts WHERE user_id = ${userId} AND id = ${id} RETURNING id`);
  return (res.rows as any[]).length > 0;
}
