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
  ledgerStatus: string;
  providerStatus: string | null;
  provider: string | null;
  providerReference: string | null;
  amount: string;
  createdAt: string | null;
  detail: string;
}

const BILL_TYPES = ["airtime", "data", "electricity", "cable"] as const;

export function classifyProviderStatus(raw: string | null | undefined): "success" | "failed" | null {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;

  if (/status "(failed|reversed)"/.test(s)) return "failed";
  if (s.includes("provider states failure")) return "failed";
  if (s.includes("nothing vended") || s.includes("not authorised")) return "failed";
  if (["failed", "failure", "declined", "reversed", "reversal"].includes(s)) return "failed";

  if (s.includes("outcome unknown")) return null;
  if (s.includes("unrecognised")) return null;
  if (/status "(pending|initiated)"/.test(s)) return null;
  if (["pending", "in_progress", "in progress", "processing", "initiated",
       "unknown", "not_found", "notfound", "not found", "404"].includes(s)) return null;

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

export async function reconciliationExceptions(
  limit = 100,
  transactionId?: number,
): Promise<ReconciliationException[]> {
  const cap = Math.min(Math.max(limit, 1), 500);
  const out: ReconciliationException[] = [];
  const kinds = BILL_TYPES.map((t) => `'${t}'`).join(",");
  const only = transactionId ? sql` AND id = ${transactionId}` : sql``;
  const onlyT = transactionId ? sql` AND t.id = ${transactionId}` : sql``;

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

export async function reconciliationExceptionCounts(): Promise<Record<string, number>> {
  const all = await reconciliationExceptions(500).catch(() => []);
  const counts: Record<string, number> = {};
  for (const e of all) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
  counts.TOTAL = all.length;
  return counts;
}
