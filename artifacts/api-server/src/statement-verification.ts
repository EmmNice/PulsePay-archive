/**
 * Statement verification — the record behind the QR code on every statement.
 *
 * ## What problem a verification code actually solves
 *
 * A PDF is trivially editable. A landlord, an employer or a visa officer handed a
 * PulsePay statement has no way to tell an authentic one from a document where the
 * closing balance was retyped — and "it has our logo on it" is not evidence.
 *
 * So each rendered statement writes a row here and prints a QR code pointing at a
 * public endpoint that reads it back. Someone checking a statement scans the code
 * and compares what PulsePay says it issued against the paper in front of them. If
 * the figures differ, the paper was altered.
 *
 * ## Why a stored record rather than a signed payload in the URL
 *
 * The self-contained alternative is to put the summary in the QR and sign it, which
 * needs no table. It was rejected: the URL would then CARRY the customer's closing
 * balance, so anywhere that URL is logged — a proxy, a browser history, a scanning
 * app's telemetry — leaks it. A random reference discloses nothing on its own, and
 * it can be revoked, which a signature cannot be.
 *
 * ## What the public endpoint may say
 *
 * Only what a verifier needs to detect tampering, and no more: the period, the
 * totals, the closing balance, the transaction count, and a MASKED name and account
 * number so they can confirm they are looking at the right person's statement
 * without the endpoint becoming a way to enumerate customer details. Whoever holds
 * the reference already holds the statement, so these are facts they have; the
 * masking is there so a guessed reference is not a disclosure.
 */
import { randomBytes } from "node:crypto";

import { and, eq, lt, sql } from "drizzle-orm";

import { db } from "./db";

/**
 * How long a verification code resolves for.
 *
 * A statement is a point-in-time document and a verifier checks it within days of
 * being handed it, not years. Expiring the code bounds how long a reference found
 * in a log or a photograph stays useful, and the statement itself remains valid and
 * readable after the code stops resolving — verification is a convenience on top of
 * the document, not the document's authority.
 */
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
  /** Full name, stored so the public endpoint can return a masked form. */
  accountName: string;
  accountNumber: string | null;
  currency: string;
}

/**
 * A reference that is safe to print, read aloud and put in a URL.
 *
 * 16 bytes of CSPRNG in base32-ish uppercase, grouped for legibility. Not
 * sequential and not derived from the customer: a reference must not be guessable,
 * because guessing one would return another customer's statement summary.
 */
export function newVerificationReference(): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0, 1
  const bytes = randomBytes(16);
  let out = "";
  for (let i = 0; i < 16; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
    if (i === 3 || i === 7 || i === 11) out += "-";
  }
  return out;
}

/**
 * Record a rendered statement and return its verification reference.
 *
 * Never throws: a statement must still be delivered if the verification row cannot
 * be written. The caller renders without a QR code in that case, which is a
 * strictly better outcome than refusing a customer their statement because an
 * auxiliary table was unavailable.
 */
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

/** Mask a name to initials plus surname: "Godson Chukwuemeka" → "G. Chukwuemeka". */
export function maskAccountName(name: string): string {
  const parts = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "—";
  if (parts.length === 1) return parts[0]!;
  const last = parts[parts.length - 1]!;
  const initials = parts.slice(0, -1).map((p) => `${p[0]!.toUpperCase()}.`).join(" ");
  return `${initials} ${last}`;
}

/** Mask an account number to its last four digits: "1234567890" → "••••••7890". */
export function maskAccountNumber(accountNumber: string | null): string | null {
  if (!accountNumber) return null;
  const s = String(accountNumber).replace(/\s+/g, "");
  if (s.length <= 4) return s;
  return `${"•".repeat(s.length - 4)}${s.slice(-4)}`;
}

/**
 * Resolve a verification reference.
 *
 * Answers "not found" and "expired" distinctly, because they mean different things
 * to someone holding a statement: one says the document was never issued by us, the
 * other says it is genuine but too old to check automatically.
 */
export async function verifyStatement(reference: string): Promise<VerificationResult> {
  const ref = String(reference ?? "").trim().toUpperCase();
  // Shape check before touching the database: the reference format is fixed, so
  // anything else is a probe and does not deserve a query.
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
