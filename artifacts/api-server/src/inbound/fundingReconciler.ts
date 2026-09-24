import { and, eq } from "drizzle-orm";

import { db } from "../db";
import { transactions, virtualAccounts } from "@workspace/db";
import { creditNoteTag } from "../idempotency";
import * as psbWaas from "../psb-waas";
import { entryAmount, entryReference, extractEntries, isCreditEntry } from "./psbLedgerEntry";

export { entryAmount, entryReference, extractEntries, isCreditEntry };

const LOOKBACK_DAYS = 2;

const PAGE_SIZE = "100";

export interface UnaccountedCredit {
  accountNumber: string;
  userId: string;
  providerRef: string | null;
  amount: number | null;
  expectedNoteTag: string | null;
  reason: "no_ledger_row" | "no_identifiable_reference";
  raw: unknown;
}

export interface InboundReconcileOutcome {
  accountsExamined: number;
  entriesExamined: number;
  creditEntries: number;
  matched: number;
  unaccounted: UnaccountedCredit[];
  errors: Array<{ accountNumber: string; error: string }>;
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export async function reconcileInboundFunding(
  opts: { lookbackDays?: number; accountLimit?: number } = {},
): Promise<InboundReconcileOutcome> {
  const out: InboundReconcileOutcome = {
    accountsExamined: 0,
    entriesExamined: 0,
    creditEntries: 0,
    matched: 0,
    unaccounted: [],
    errors: [],
  };

  const accounts = await db
    .select({ accountNumber: virtualAccounts.accountNumber, userId: virtualAccounts.userId })
    .from(virtualAccounts)
    .where(and(eq(virtualAccounts.isActive, true), eq(virtualAccounts.provider, "psb")))
    .limit(opts.accountLimit ?? 500);

  const to = new Date();
  const from = new Date(to.getTime() - (opts.lookbackDays ?? LOOKBACK_DAYS) * 86_400_000);

  for (const account of accounts) {
    out.accountsExamined += 1;

    let envelope: unknown;
    try {
      envelope = await psbWaas.walletTransactions({
        accountNumber: account.accountNumber,
        fromDate: isoDay(from),
        toDate: isoDay(to),
        numberOfItems: PAGE_SIZE,
      });
    } catch (err) {
      out.errors.push({
        accountNumber: account.accountNumber,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const entries = extractEntries(envelope);
    if (entries === null) {
      out.errors.push({
        accountNumber: account.accountNumber,
        error: "unrecognised wallet_transactions envelope shape",
      });
      continue;
    }

    for (const entry of entries) {
      out.entriesExamined += 1;
      if (!isCreditEntry(entry)) continue;
      out.creditEntries += 1;

      const providerRef = entryReference(entry);
      if (!providerRef) {
        out.unaccounted.push({
          accountNumber: account.accountNumber,
          userId: account.userId,
          providerRef: null,
          amount: entryAmount(entry),
          expectedNoteTag: null,
          reason: "no_identifiable_reference",
          raw: entry,
        });
        continue;
      }

      const noteTag = creditNoteTag({ kind: "bank_credit", provider: "psb", reference: providerRef });
      const [existing] = await db
        .select({ id: transactions.id })
        .from(transactions)
        .where(eq(transactions.note, noteTag))
        .limit(1);

      if (existing) {
        out.matched += 1;
        continue;
      }

      out.unaccounted.push({
        accountNumber: account.accountNumber,
        userId: account.userId,
        providerRef,
        amount: entryAmount(entry),
        expectedNoteTag: noteTag,
        reason: "no_ledger_row",
        raw: entry,
      });
    }
  }

  if (out.unaccounted.length > 0) {
    console.error(
      `[InboundRecon] ${out.unaccounted.length} credit(s) 9PSB reports that PulsePay has no ledger ` +
        `row for, across ${out.accountsExamined} account(s). ` +
        out.unaccounted
          .map((u) => `${u.accountNumber}/${u.providerRef ?? "no-ref"}=${u.amount ?? "?"}`)
          .join(", "),
    );
  } else {
    console.log(
      `[InboundRecon] ${out.accountsExamined} account(s), ${out.creditEntries} credit entr(ies), ` +
        `${out.matched} matched, 0 unaccounted, ${out.errors.length} unreadable.`,
    );
  }

  return out;
}
