/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Ask 9PSB what landed, instead of only waiting to be told.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The gap this closes
 *
 * Inbound funding had **no reconciliation of any kind**. Every naira that enters PulsePay through a
 * bank transfer depends on one inbound webhook: `POST /api/webhooks/psb`. If that delivery is lost,
 * rejected, or fails after 9PSB exhausts its ten retries, the money is in the customer's 9PSB wallet
 * and absent from PulsePay's ledger, and **nothing discovers it** — not a sweep, not a report, not an
 * alert. `transactions.reconciliation_status`, `last_requery_at` and `requery_attempts` exist and are
 * written only by bill vends; the nightly reconciler compares Flutterwave rows and cannot compute
 * amounts because `webhook_logs` stores none.
 *
 * That is the same shape of defect as the card withdrawal that could never settle: a single inbound
 * webhook treated as the only source of truth about money that has already moved.
 *
 * ## Why this can exist at all
 *
 * Because 9PSB already exposes the authoritative list, and we already had a typed client for it that
 * **nothing called**: `walletTransactions()` in `psb-waas.ts`, `POST /api/v1/wallet_transactions`.
 * Verified against the sandbox with the deployment's own credentials — HTTP 200,
 * `{"status":"SUCCESS","message":"Transaction history","data":{"responseCode":"00","successful":true,
 * "message":[]}}`. The ability to check was built and left unwired, exactly as `getCardTransactions`
 * had been.
 *
 * ## Why this REPORTS and does not credit — read this before changing it
 *
 * It would be easy to make this credit automatically, and it would be wrong today.
 *
 * A credit is only safe if it can be tied to the SAME idempotency marker the webhook path would
 * use — `creditNoteTag({ kind: "bank_credit", provider: "psb", reference })`, which becomes
 * `psb_ref:<ref>` and is protected by the partial unique index `uniq_transactions_credit_marker`. That
 * marker is derived from 9PSB's own session reference (`nipsessionid` / `transaction.externalreference`).
 * If a `wallet_transactions` entry does not carry that same reference under a key we can identify, then
 * crediting from it would write a DIFFERENT marker, the unique index would not fire, and a customer
 * whose webhook later arrived would be credited twice.
 *
 * **The entry shape is currently unverified.** Every sandbox account returns an empty list, because no
 * inbound funding has ever occurred on this deployment — there is no test inflow to inspect. Guessing
 * the reference key from documentation and crediting real money on that guess is precisely the
 * assumption this whole exercise exists to eliminate.
 *
 * So this sweep does the half that is provably safe: it asks 9PSB what it has, compares against our
 * ledger, and reports anything we cannot account for — loudly, with the numbers. That converts
 * "silently lost forever" into "visible within the hour", which is the property that actually matters,
 * and it moves no money on a guess.
 *
 * Promoting it to auto-credit requires one thing: a real sandbox inflow whose `wallet_transactions`
 * entry we can read, so the reference key is a fact rather than an inference. That is recorded as the
 * next step in `docs/psb-inbound-funding-certification.md`.
 */
import { and, eq } from "drizzle-orm";

import { db } from "../db";
import { transactions, virtualAccounts } from "@workspace/db";
import { creditNoteTag } from "../idempotency";
import * as psbWaas from "../psb-waas";
/*
 * The pure decisions live in their own module so they can be unit-tested without a database — this
 * file imports `../db`, which throws at import time without DATABASE_URL. Same reasoning as
 * `cards/issuerLedgerMatch.ts`.
 */
import { entryAmount, entryReference, extractEntries, isCreditEntry } from "./psbLedgerEntry";

export { entryAmount, entryReference, extractEntries, isCreditEntry };

/** How far back each sweep looks. 9PSB retries for a while; a day covers a lost delivery comfortably. */
const LOOKBACK_DAYS = 2;

/** Entries requested per account. 9PSB takes this as a string, per their spec. */
const PAGE_SIZE = "100";

export interface UnaccountedCredit {
  accountNumber: string;
  userId: string;
  /** The reference we could identify on the entry, if any. */
  providerRef: string | null;
  amount: number | null;
  /** The marker we looked for in `transactions.note`. Null when no reference could be identified. */
  expectedNoteTag: string | null;
  /** Why this entry could not be matched. */
  reason: "no_ledger_row" | "no_identifiable_reference";
  /** The raw entry, so an operator can read what 9PSB actually said. */
  raw: unknown;
}

export interface InboundReconcileOutcome {
  accountsExamined: number;
  entriesExamined: number;
  creditEntries: number;
  matched: number;
  /** Credits 9PSB reports that we have no ledger row for. Money owed to a customer. */
  unaccounted: UnaccountedCredit[];
  /** Accounts we could not read — an unreachable provider is not evidence of anything. */
  errors: Array<{ accountNumber: string; error: string }>;
}

/** `YYYY-MM-DD`, which is the only format 9PSB accepts. */
function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}





/**
 * Compare 9PSB's transaction list against our ledger for every active 9PSB account.
 *
 * Read-only with respect to money. It writes nothing and credits nothing — see the module docblock.
 */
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
      /*
       * An unreachable provider is not evidence that nothing landed. Counted and skipped, never
       * interpreted — the same rule the card withdrawal reconciler follows.
       */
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

      /*
       * The SAME marker the webhook path writes, from the same function — so "did we credit this?" is
       * asked in exactly the terms the credit was recorded in, rather than by a second convention that
       * could disagree with the first.
       */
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
    /*
     * Loud, and with the numbers, because this is the alarm the flow never had. Each line is a
     * customer whose money is at 9PSB and not in their PulsePay balance.
     */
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
