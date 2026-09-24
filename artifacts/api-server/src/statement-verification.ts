import { randomBytes } from "node:crypto";

import { and, eq, lt, sql } from "drizzle-orm";

import { db } from "./db";

export const VERIFICATION_TTL_DAYS = 180;

export interface StatementFacts {
  userId: string;
  periodFrom: Date;
  periodTo: Date;
  openingBalance: number | null;
  closingBalance: number | null;
  totalCredits: number;
  totalDebits: number;
  transactionCount: number;
  accountName: string;
  accountNumber: string | null;
  currency: string;
}

export function newVerificationReference(): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(16);
  let out = "";
  for (let i = 0; i < 16; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
    if (i === 3 || i === 7 || i === 11) out += "-";
  }
  return out;
}

export async function recordStatementIssue(facts: StatementFacts): Promise<string | null> {
  const reference = newVerificationReference();
  try {
    await db.execute(sql`
      INSERT INTO statement_verifications (
        reference, user_id, period_from, period_to,
        opening_balance, closing_balance, total_credits, total_debits,
        transaction_count, account_name, account_number, currency
      ) VALUES (
        ${reference}, ${facts.userId}, ${facts.periodFrom.toISOString()}, ${facts.periodTo.toISOString()},
        ${facts.openingBalance}, ${facts.closingBalance}, ${facts.totalCredits.toFixed(2)}, ${facts.totalDebits.toFixed(2)},
        ${facts.transactionCount}, ${facts.accountName}, ${facts.accountNumber}, ${facts.currency}
      )
    `);
    return reference;
  } catch (e: any) {
    console.error(
      `[statements] Could not record statement verification (${e?.message}) — ` +
        "the statement will be issued without a QR code.",
    );
    return null;
  }
}

export interface VerificationResult {
  found: boolean;
  expired?: boolean;
  statement?: {
    reference: string;
    issuedAt: string;
    period: { from: string; to: string };
    accountName: string;
    accountNumber: string | null;
    currency: string;
    openingBalance: number | null;
    closingBalance: number | null;
    totalMoneyIn: number;
    totalMoneyOut: number;
    transactionCount: number;
  };
}

export function maskAccountName(name: string): string {
  const parts = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "—";
  if (parts.length === 1) return parts[0]!;
  const last = parts[parts.length - 1]!;
  const initials = parts.slice(0, -1).map((p) => `${p[0]!.toUpperCase()}.`).join(" ");
  return `${initials} ${last}`;
}

export function maskAccountNumber(accountNumber: string | null): string | null {
  if (!accountNumber) return null;
  const s = String(accountNumber).replace(/\s+/g, "");
  if (s.length <= 4) return s;
  return `${"•".repeat(s.length - 4)}${s.slice(-4)}`;
}

export async function verifyStatement(reference: string): Promise<VerificationResult> {
  const ref = String(reference ?? "").trim().toUpperCase();
  if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(ref)) {
    return { found: false };
  }

  const result = await db.execute(sql`
    SELECT reference, user_id, period_from, period_to, opening_balance, closing_balance,
           total_credits, total_debits, transaction_count, account_name, account_number,
           currency, issued_at
      FROM statement_verifications
     WHERE reference = ${ref}
     LIMIT 1
  `);
  const row = result.rows[0] as any;
  if (!row) return { found: false };

  const issuedAt = new Date(row.issued_at);
  const expiresAt = new Date(issuedAt.getTime() + VERIFICATION_TTL_DAYS * 24 * 60 * 60 * 1000);
  if (Date.now() > expiresAt.getTime()) return { found: true, expired: true };

  const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

  return {
    found: true,
    expired: false,
    statement: {
      reference: row.reference,
      issuedAt: issuedAt.toISOString(),
      period: {
        from: new Date(row.period_from).toISOString(),
        to: new Date(row.period_to).toISOString(),
      },
      accountName: maskAccountName(row.account_name),
      accountNumber: maskAccountNumber(row.account_number),
      currency: row.currency ?? "NGN",
      openingBalance: num(row.opening_balance),
      closingBalance: num(row.closing_balance),
      totalMoneyIn: Number(row.total_credits ?? 0),
      totalMoneyOut: Number(row.total_debits ?? 0),
      transactionCount: Number(row.transaction_count ?? 0),
    },
  };
}
