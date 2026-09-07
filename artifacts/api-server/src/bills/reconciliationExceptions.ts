/**
 * Where our ledger and the provider's records disagree.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why detection is separate from resolution
 *
 * Every one of these five conditions is a genuine loss of money in one direction or the other, and
 * every one of them is only fixable by a person who can look at both sides. So this module DETECTS
 * and NAMES them and does nothing else — it moves no money, changes no status, and calls no provider.
 *
 * That restraint is the point. The bug this whole area is recovering from was an automated process
 * deciding, on no evidence, that an unresolved vend had not happened and refunding it. A detector that
 * could also act would be the same mistake with more steps.
 *
 * ## The five classes, and what each one costs
 *
 * 1. PROVIDER_SUCCESS_LEDGER_UNKNOWN
 *    The provider says delivered; our row is still `processing`. Costs nothing yet, but the customer
 *    is being shown "pending" for a service they already have, and the row will keep being requeried.
 *
 * 2. PROVIDER_FAILED_LEDGER_SUCCESS
 *    The provider says it failed; we told the customer it succeeded and kept their money. This is the
 *    one that becomes a dispute.
 *
 * 3. FLOAT_DEBITED_CUSTOMER_REFUNDED
 *    A provider cost was recorded — so our float paid — and we also refunded the customer. We are out
 *    the face value with nothing to show for it.
 *
 * 4. REFUNDED_BUT_PROVIDER_DELIVERED
 *    We refunded and the provider's own last word is that it delivered. The customer has the service
 *    AND their money. This is the exact outcome the thirty-minute blind refund was producing.
 *
 * 5. DUPLICATE_PROVIDER_VEND
 *    Two ledger rows share one provider reference, or one row carries two provider costs. Either
 *    means a service was bought twice for one payment.
 *
 * ## Where "the provider debited our float" is actually recorded
 *
 * There is no provider-cost table. `billProviderCost.ts` books the real wholesale figure into
 * `platform_revenue` as `type = 'bill_provider_cost'` with `reference_id = String(transactionId)`,
 * so that is what classes 3 and 5b join against.
 *
 * One honest limitation follows from it: **only VTpass reports its own price.** 9PSB VAS never tells
 * us what a vend cost, so `recordProviderCost` is only ever called on the VTpass path and no 9PSB
 * vend produces one of these rows. Classes 3 and 5b therefore cover VTpass only. That is a gap in the
 * provider's data, not in this query, and it is stated here rather than left to be discovered by
 * somebody trusting a clean report. Classes 1, 2, 4 and 5 work for both providers.
 *
 * ## Read-only, and bounded
 *
 * Every query is a bounded SELECT over indexed columns. Nothing here writes, so it is safe to expose
 * to an admin route and safe to run on a schedule.
 */

import { sql } from "drizzle-orm";

import { db } from "../db.js";
import { BILL_PROVIDER_COST_TYPE } from "../billProviderCost.js";

export type ExceptionKind =
  | "PROVIDER_SUCCESS_LEDGER_UNKNOWN"
  | "PROVIDER_FAILED_LEDGER_SUCCESS"
  | "FLOAT_DEBITED_CUSTOMER_REFUNDED"
  | "REFUNDED_BUT_PROVIDER_DELIVERED"
  | "DUPLICATE_PROVIDER_VEND";

export interface ReconciliationException {
  kind: ExceptionKind;
  transactionId: number;
  /** What each side says, so the disagreement is legible without a second query. */
  ledgerStatus: string;
  providerStatus: string | null;
  provider: string | null;
  providerReference: string | null;
  amount: string;
  createdAt: string | null;
  /** Plain-language statement of the disagreement and which way the money went. */
  detail: string;
}

/** Bill rows only. Card and transfer flows have their own reconcilers and their own invariants. */
const BILL_TYPES = ["airtime", "data", "electricity", "cable"] as const;

/**
 * Reduce a stored `provider_status` to the only question these checks ask of it: did the provider
 * say the service was DELIVERED, did it say it was NOT, or did it not say?
 *
 * ## Why this matches our own phrases rather than parsing the provider's codes
 *
 * `provider_status` is not arbitrary text. It is written in exactly two places — `settleVend` stores
 * `classifyVtpass().reason`, and `reconcilePendingBills` stores 9PSB's raw status — so the set of
 * strings that can appear here is closed and defined in this repository. Matching the literals our
 * own classifier emits is therefore checkable, and `reconciliationExceptions.test.ts` pins it by
 * feeding the real output of `classifyVtpass` through this function for every branch it has.
 *
 * The first attempt at this parsed VTpass response codes out of the prose with a regex, and it was
 * wrong in the most expensive available direction. `classifyVtpass` emits
 * `code 000 with status "failed"` for a DEFINITIVE FAILURE, and a `code 000 → success` rule read that
 * as delivered — which would report a correctly-refunded transaction as
 * REFUNDED_BUT_PROVIDER_DELIVERED and send an operator to reverse a refund the customer was owed. The
 * same rule also turned `code 000 but status "pending"` into a success, inventing a delivery out of an
 * explicit "ask again later".
 *
 * Hence the order below: **every failure and every unknown is decided before any success.** A code is
 * only a success when the provider named the outcome, never when it merely accepted the request.
 *
 * ## Unrecognised means null, deliberately
 *
 * Anything not listed returns `null` and produces no exception. Guessing would manufacture a
 * disagreement that does not exist and send somebody hunting for money nobody lost — which costs more
 * credibility than a missed row costs money, because an operator who finds one phantom entry stops
 * trusting the whole queue.
 */
export function classifyProviderStatus(raw: string | null | undefined): "success" | "failed" | null {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;

  /* ── Definitely not delivered ─────────────────────────────────────────────
   * `status "failed"` / `status "reversed"` covers classifyVtpass's `code 000 with status "..."`,
   * which is a stated failure despite the success code. It MUST be tested before anything looks at
   * the code, which is the bug described above.
   */
  if (/status "(failed|reversed)"/.test(s)) return "failed";
  /* `code NNN — provider states failure` (FAILED_CODES). */
  if (s.includes("provider states failure")) return "failed";
  /* `code NNN — request rejected, nothing vended` (NO_ATTEMPT_CODES) and the 401/403 form. */
  if (s.includes("nothing vended") || s.includes("not authorised")) return "failed";
  /* 9PSB's raw vocabulary, and the bare words either provider may send. */
  if (["failed", "failure", "declined", "reversed", "reversal"].includes(s)) return "failed";

  /* ── Explicitly not yet known ─────────────────────────────────────────────
   * Listed before the success cases so no "accepted, ask again" reply can be mistaken for a delivery.
   */
  if (s.includes("outcome unknown")) return null;          // INDETERMINATE_CODES
  if (s.includes("unrecognised")) return null;             // unknown status, or unreadable reply
  if (/status "(pending|initiated)"/.test(s)) return null;  // code 000, no final status yet
  if (["pending", "in_progress", "in progress", "processing", "initiated",
       "unknown", "not_found", "notfound", "not found", "404"].includes(s)) return null;

  /* ── Delivered, stated as such ────────────────────────────────────────────
   * `delivered` is classifyVtpass's exact DELIVERED reason; the rest are 9PSB's and the generic forms.
   */
  if (["delivered", "success", "successful", "completed"].includes(s)) return "success";

  return null;
}

async function rows(query: ReturnType<typeof sql>): Promise<any[]> {
  const r: any = await db.execute(query);
  return r?.rows ?? r ?? [];
}

function toException(
  kind: ExceptionKind,
  r: any,
  detail: string,
): ReconciliationException {
  return {
    kind,
    transactionId: Number(r.id),
    ledgerStatus: String(r.status),
    providerStatus: r.provider_status ?? null,
    provider: r.bill_provider ?? null,
    providerReference: r.gateway_transaction_reference ?? null,
    amount: String(r.amount),
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
    detail,
  };
}

/**
 * Every disagreement currently visible between our ledger and what the providers told us.
 *
 * Never throws: a detector that can take the admin page down with it is a detector nobody will look
 * at. Each class is caught independently so one broken query cannot hide the other four.
 */
export async function reconciliationExceptions(
  limit = 100,
  /**
   * Narrow to one transaction, for the admin trace of a single row.
   *
   * Deliberately a parameter on THIS function rather than a second set of queries next door. The
   * trace of one transaction and the queue of all of them must never be able to disagree about
   * whether a row is an exception — two copies of six predicates would drift, and the first person
   * to notice would be an operator holding a trace that says "clean" for a row the queue is
   * flagging.
   */
  transactionId?: number,
): Promise<ReconciliationException[]> {
  const cap = Math.min(Math.max(limit, 1), 500);
  const out: ReconciliationException[] = [];
  const kinds = BILL_TYPES.map((t) => `'${t}'`).join(",");
  /*
   * Two fragments because half the queries alias `transactions` as `t` and half do not. Empty when
   * unscoped, so the queue's SQL is byte-identical to what it was before this parameter existed.
   */
  const only = transactionId ? sql` AND id = ${transactionId}` : sql``;
  const onlyT = transactionId ? sql` AND t.id = ${transactionId}` : sql``;

  /* ── 1. Provider says delivered, we are still unresolved ─────────────────── */
  await rows(sql`
    SELECT id, status, provider_status, bill_provider, gateway_transaction_reference, amount, created_at
    FROM transactions
    WHERE type IN (${sql.raw(kinds)})
      AND status = 'processing'
      AND provider_status IS NOT NULL${only}
    ORDER BY created_at DESC LIMIT ${cap}
  `)
    .then((rs) => {
      for (const r of rs) {
        if (classifyProviderStatus(r.provider_status) !== "success") continue;
        out.push(
          toException(
            "PROVIDER_SUCCESS_LEDGER_UNKNOWN",
            r,
            `${r.bill_provider ?? "provider"} reports "${r.provider_status}" but our row is still ` +
              `processing. The customer has the service and is being shown a pending payment. ` +
              `Settle the row as completed once confirmed — do NOT refund.`,
          ),
        );
      }
    })
    .catch((e) => console.error(`[ReconExceptions] class 1 failed: ${e?.message}`));

  /* ── 2. Provider says failed, we recorded success ─────────────────────────── */
  await rows(sql`
    SELECT id, status, provider_status, bill_provider, gateway_transaction_reference, amount, created_at
    FROM transactions
    WHERE type IN (${sql.raw(kinds)})
      AND status = 'completed'
      AND provider_status IS NOT NULL${only}
    ORDER BY created_at DESC LIMIT ${cap}
  `)
    .then((rs) => {
      for (const r of rs) {
        if (classifyProviderStatus(r.provider_status) !== "failed") continue;
        out.push(
          toException(
            "PROVIDER_FAILED_LEDGER_SUCCESS",
            r,
            `${r.bill_provider ?? "provider"} reports "${r.provider_status}" but we marked this ` +
              `completed and kept the customer's ₦${r.amount}. If the provider is right, the customer ` +
              `is owed a refund.`,
          ),
        );
      }
    })
    .catch((e) => console.error(`[ReconExceptions] class 2 failed: ${e?.message}`));

  /* ── 3. Our float paid AND we refunded the customer ───────────────────────── */
  await rows(sql`
    SELECT t.id, t.status, t.provider_status, t.bill_provider,
           t.gateway_transaction_reference, t.amount, t.created_at,
           c.wholesale_cost
    FROM transactions t
    JOIN platform_revenue c
      ON c.reference_id = t.id::text
     AND c.type = ${BILL_PROVIDER_COST_TYPE}
    WHERE t.type IN (${sql.raw(kinds)})
      AND t.status = 'refunded'
      /*
       * A zero or absent wholesale cost is not evidence our float paid. Only a positive charge
       * means the provider actually took money, and only then is the refund a double loss.
       */
      AND coalesce(c.wholesale_cost, 0) > 0${onlyT}
    ORDER BY t.created_at DESC LIMIT ${cap}
  `)
    .then((rs) => {
      for (const r of rs) {
        out.push(
          toException(
            "FLOAT_DEBITED_CUSTOMER_REFUNDED",
            r,
            `Our float was charged ₦${r.wholesale_cost} by ${r.bill_provider ?? "the provider"} for ` +
              `this vend AND the customer was refunded ₦${r.amount}. PulsePay is out of pocket; ` +
              `recover from the provider or reverse the refund.`,
          ),
        );
      }
    })
    .catch((e) => console.error(`[ReconExceptions] class 3 failed: ${e?.message}`));

  /* ── 4. We refunded but the provider's last word was delivered ────────────── */
  await rows(sql`
    SELECT id, status, provider_status, bill_provider, gateway_transaction_reference, amount, created_at
    FROM transactions
    WHERE type IN (${sql.raw(kinds)})
      AND status = 'refunded'
      AND provider_status IS NOT NULL${only}
    ORDER BY created_at DESC LIMIT ${cap}
  `)
    .then((rs) => {
      for (const r of rs) {
        if (classifyProviderStatus(r.provider_status) !== "success") continue;
        out.push(
          toException(
            "REFUNDED_BUT_PROVIDER_DELIVERED",
            r,
            `We refunded ₦${r.amount} but ${r.bill_provider ?? "the provider"} reports ` +
              `"${r.provider_status}". The customer has both the service and their money. This is the ` +
              `outcome the thirty-minute auto-refund used to produce.`,
          ),
        );
      }
    })
    .catch((e) => console.error(`[ReconExceptions] class 4 failed: ${e?.message}`));

  /* ── 5. Duplicate vending ─────────────────────────────────────────────────── */
  await rows(sql`
    SELECT t.id, t.status, t.provider_status, t.bill_provider,
           t.gateway_transaction_reference, t.amount, t.created_at,
           d.n AS duplicate_count
    FROM transactions t
    JOIN (
      SELECT gateway_transaction_reference AS ref, count(*) AS n
      FROM transactions
      WHERE type IN (${sql.raw(kinds)})
        AND gateway_transaction_reference IS NOT NULL
      GROUP BY gateway_transaction_reference
      HAVING count(*) > 1
    ) d ON d.ref = t.gateway_transaction_reference
    WHERE t.type IN (${sql.raw(kinds)})${onlyT}
    ORDER BY t.created_at DESC LIMIT ${cap}
  `)
    .then((rs) => {
      for (const r of rs) {
        out.push(
          toException(
            "DUPLICATE_PROVIDER_VEND",
            r,
            `Provider reference ${r.gateway_transaction_reference} appears on ` +
              `${r.duplicate_count} ledger rows. One payment, more than one vend — check whether the ` +
              `provider delivered twice.`,
          ),
        );
      }
    })
    .catch((e) => console.error(`[ReconExceptions] class 5 failed: ${e?.message}`));

  /*
   * A second cost row against one transaction is the other shape of duplicate vending: one ledger
   * row, two provider charges. Kept separate from the reference check above because the evidence is
   * different — this one is visible only in the provider-cost rows.
   */
  await rows(sql`
    SELECT t.id, t.status, t.provider_status, t.bill_provider,
           t.gateway_transaction_reference, t.amount, t.created_at,
           count(c.id) AS duplicate_count
    FROM transactions t
    JOIN platform_revenue c
      ON c.reference_id = t.id::text
     AND c.type = ${BILL_PROVIDER_COST_TYPE}
    WHERE t.type IN (${sql.raw(kinds)})${onlyT}
    GROUP BY t.id, t.status, t.provider_status, t.bill_provider,
             t.gateway_transaction_reference, t.amount, t.created_at
    HAVING count(c.id) > 1
    ORDER BY t.created_at DESC LIMIT ${cap}
  `)
    .then((rs) => {
      for (const r of rs) {
        out.push(
          toException(
            "DUPLICATE_PROVIDER_VEND",
            r,
            `This transaction carries ${r.duplicate_count} provider cost records — the provider was ` +
              `charged more than once for one payment.`,
          ),
        );
      }
    })
    .catch((e) => console.error(`[ReconExceptions] class 5b failed: ${e?.message}`));

  return out;
}

/** Counts per class, for a badge. Cheap enough to call on an admin page load. */
export async function reconciliationExceptionCounts(): Promise<Record<string, number>> {
  const all = await reconciliationExceptions(500).catch(() => []);
  const counts: Record<string, number> = {};
  for (const e of all) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
  counts.TOTAL = all.length;
  return counts;
}
