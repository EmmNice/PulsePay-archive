/**
 * VTPASS PREPAID FLOAT RECONCILIATION.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * The chain this establishes, using only figures VTpass actually reports:
 *
 *     VTpass-reported prepaid balance
 *       ↔ provider-reported wholesale cost per vend
 *       ↔ every vend/debit and its provider reference
 *       ↔ the PulsePay customer ledger entry behind it
 *       ↔ asset:vas_prepaid in the immutable journal
 *
 * ## What makes VTpass different from 9PSB, and why only VTpass is reconcilable
 *
 * VTpass answers two questions nobody else here answers: `GET /api/balance` returns OUR prepaid
 * balance, and every vend reply carries `total_amount` — what it charged that balance. Those are the
 * two authoritative anchors a reconciliation needs. 9PSB VAS reports neither: its cost figure is our
 * own catalogue price passed back to us, and there is no balance endpoint at all. So 9PSB volume is
 * counted and reported SEPARATELY as un-evidenced, never folded into the reconciled figure.
 *
 * ## The one thing this deliberately does NOT do
 *
 * It does not balance the account. Topping up the VTpass float is a bank transfer somebody makes by
 * hand, and nothing in this system records it — so the difference between what VTpass says we hold and
 * what our records say we drew down includes every top-up ever made. That difference is reported as
 * `unexplainedDeltaMinor` with a stated reason. It is NOT closed with an inferred top-up entry: a
 * fabricated balancing figure would make the reconciliation appear complete while proving nothing, and
 * it would corrupt the one account that could otherwise be checked.
 *
 * What IS reconcilable today, exactly:
 *   · every provider-reported drawdown against the journal's `asset:vas_prepaid`
 *   · every vend against a cost row, and every cost row against a vend
 *   · every refunded vend against a reversal of its cost
 *
 * Those are proven. The float's absolute level against VTpass's own figure is NOT, and the status
 * says so rather than implying otherwise.
 */
import { sql } from "drizzle-orm";

import { db } from "../db";
import { BILL_PROVIDER_COST_TYPE, PROVIDER_REPORTED_COST_PROVIDER } from "../billProviderCost";

/** VAS transaction types that draw down a prepaid provider float. */
export const VAS_VEND_TYPES = ["airtime", "data", "cable", "electricity", "subscription"] as const;

/**
 * How a vend and its provider-reported cost line up. Every vend lands in exactly one class.
 *
 * · MATCHED                    — delivered, one cost row, cost is evidence. Reconcilable.
 * · MISSING_COST               — delivered but the provider's figure was never recorded, so the
 *                                drawdown is real and unquantified. The journal is wrong by the margin.
 * · DUPLICATE_COST             — more than one cost row for one vend. The drawdown is double-counted.
 * · REFUNDED_COST_NOT_REVERSED — the customer was refunded but the cost row still stands. Either the
 *                                provider did not charge us (so the cost is fiction) or it did and the
 *                                loss is real; both need a person, and they are not the same event.
 * · FAILED_WITH_COST           — the vend failed and a cost was still charged. A real loss, and the
 *                                one class where money left with nothing delivered.
 * · UNEVIDENCED_PROVIDER       — a vend through a provider that does not report its own cost (9PSB).
 *                                Counted, never reconciled, never folded into the matched figure.
 */
export type VasVendClass =
  | "MATCHED"
  | "MISSING_COST"
  | "DUPLICATE_COST"
  | "REFUNDED_COST_NOT_REVERSED"
  | "FAILED_WITH_COST"
  | "UNEVIDENCED_PROVIDER";

export interface VasVendRow {
  transactionId: number;
  type: string;
  provider: string | null;
  status: string;
  /** What the customer was debited. */
  customerMinor: number;
  /** What the provider said it charged us. Null when no cost row exists. */
  wholesaleMinor: number | null;
  costRowCount: number;
  providerReference: string | null;
  refunded: boolean;
  classification: VasVendClass;
}

export interface VasReconciliation {
  provider: string;
  /** The authoritative figure, as VTpass reported it. Null when no snapshot has been taken. */
  providerBalanceMinor: number | null;
  providerBalanceTakenAt: string | null;
  /** The journal's position for the prepaid float. */
  journalPrepaidMinor: number;
  /** Sum of provider-reported drawdowns we have recorded, for matched vends. */
  recordedDrawdownMinor: number;
  /** Vend volume through providers that do not report a cost. Never part of the reconciled figure. */
  unevidencedDrawdownMinor: number;
  /** Money INTO the float that an operator has attested to, excluding the opening position. */
  recordedTopupMinor: number;
  /** The opening position an operator declared, kept separate from real top-ups for its whole life. */
  openingPositionMinor: number;
  /** How many top-up rows back those figures, so the attestation trail is visible in the report. */
  topupCount: number;
  counts: Record<VasVendClass, number>;
  /** Vends needing a person, capped. Never the whole table. */
  exceptions: VasVendRow[];
  /** Cost rows with no vend behind them. */
  unmatchedCostRows: Array<{ referenceId: string | null; wholesaleMinor: number }>;
  /**
   * VTpass-reported balance minus the journal's position for the float. Zero means the movement is
   * fully accounted for. Null when no snapshot exists to compare against.
   *
   * Before top-ups were recordable this could never be zero, because it contained every bank transfer
   * ever made into the float. It is now a real reconciliation figure — and it is still never CLOSED by
   * us: a non-zero value means a top-up is unrecorded or a drawdown is unexplained, and the answer is
   * for somebody to record the missing evidence, not for this function to invent it.
   */
  unexplainedDeltaMinor: number | null;
  status: VasReconciliationStatus;
  reason: string;
}

export type VasReconciliationStatus =
  /**
   * The whole movement is accounted for: every vend matched, the journal agrees, and what the journal
   * says we hold equals what VTpass says we hold. This is only reachable once top-ups are recorded —
   * before that the float's level could never be checked, only its drawdown.
   */
  | "RECONCILED"
  /**
   * Drawdown proven, level not. Every vend matched and the journal agrees, but the float's absolute
   * position still disagrees with VTpass's own figure — normally because a top-up (or the opening
   * position) has not been recorded.
   */
  | "DRAWDOWN_RECONCILED"
  /** Vends need a person: missing, duplicated, or a refund whose cost was never reversed. */
  | "EXCEPTIONS_FOUND"
  /** The journal disagrees with the provider-reported drawdown it should equal. */
  | "JOURNAL_DISAGREES"
  /** No provider balance snapshot exists, so there is no authoritative anchor at all. */
  | "NO_PROVIDER_ANCHOR";

const EMPTY_COUNTS: Record<VasVendClass, number> = {
  MATCHED: 0,
  MISSING_COST: 0,
  DUPLICATE_COST: 0,
  REFUNDED_COST_NOT_REVERSED: 0,
  FAILED_WITH_COST: 0,
  UNEVIDENCED_PROVIDER: 0,
};

/**
 * Classify one vend. Pure, so the rules are testable without a database.
 *
 * The order of the checks is the order of severity, and it matters: a refunded vend that also has two
 * cost rows is reported as the refund problem, because that is the one where a customer's money is
 * involved.
 */
export function classifyVend(row: {
  provider: string | null;
  status: string;
  refunded: boolean;
  wholesaleMinor: number | null;
  costRowCount: number;
}): VasVendClass {
  if (row.provider !== PROVIDER_REPORTED_COST_PROVIDER) return "UNEVIDENCED_PROVIDER";
  if (row.refunded && row.costRowCount > 0) return "REFUNDED_COST_NOT_REVERSED";
  if (row.status === "failed" && row.costRowCount > 0) return "FAILED_WITH_COST";
  if (row.costRowCount > 1) return "DUPLICATE_COST";
  if (row.costRowCount === 0 || row.wholesaleMinor === null) return "MISSING_COST";
  return "MATCHED";
}

interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/** Runs against the live pool by default; a connection can be injected for tests. */
export async function reconcileVtpassPrepaid(dbq?: Queryable): Promise<VasReconciliation> {
  const q: Queryable =
    dbq ??
    ({
      async query(text: string, params?: unknown[]) {
        const r: any = await db.execute(sql.raw(bindParams(text, params ?? [])));
        return { rows: (r?.rows ?? r) as any[] };
      },
    } as Queryable);

  const typeList = VAS_VEND_TYPES.map((t) => `'${t}'`).join(",");

  /*
   * One pass over the vends with their cost rows attached.
   *
   * `platform_revenue.reference_id` is the transaction id as text — that is the join, and it is the
   * only link between a vend and what it cost. A LEFT JOIN with a count rather than a plain join,
   * because a MISSING cost row and a DUPLICATED one are different findings and an inner join would
   * silently drop the first.
   */
  const vends = await q.query(
    `
    SELECT t.id,
           t.type,
           t.bill_provider                                  AS provider,
           t.status,
           ROUND(t.amount * 100)::bigint                     AS customer_minor,
           t.gateway_transaction_reference                   AS provider_reference,
           (t.status = 'refunded' OR t.refund_status IS NOT NULL) AS refunded,
           c.n                                               AS cost_rows,
           c.wholesale_minor
      FROM transactions t
      LEFT JOIN (
        SELECT reference_id,
               count(*)::int AS n,
               ROUND(SUM(COALESCE(wholesale_cost, 0)) * 100)::bigint AS wholesale_minor
          FROM platform_revenue
         WHERE type = '${BILL_PROVIDER_COST_TYPE}'
         GROUP BY reference_id
      ) c ON c.reference_id = t.id::text
     WHERE t.type IN (${typeList})
     ORDER BY t.id DESC
    `,
  );

  const counts: Record<VasVendClass, number> = { ...EMPTY_COUNTS };
  const exceptions: VasVendRow[] = [];
  let recordedDrawdownMinor = 0;
  let unevidencedDrawdownMinor = 0;

  for (const r of vends.rows) {
    const costRowCount = Number(r.cost_rows ?? 0);
    const wholesaleMinor = r.wholesale_minor === null || r.wholesale_minor === undefined
      ? null
      : Number(r.wholesale_minor);
    const row: VasVendRow = {
      transactionId: Number(r.id),
      type: String(r.type),
      provider: r.provider === null || r.provider === undefined ? null : String(r.provider),
      status: String(r.status),
      customerMinor: Number(r.customer_minor ?? 0),
      wholesaleMinor,
      costRowCount,
      providerReference: r.provider_reference ?? null,
      refunded: r.refunded === true,
      classification: "MATCHED",
    };
    row.classification = classifyVend(row);
    counts[row.classification] += 1;

    if (row.classification === "MATCHED") {
      recordedDrawdownMinor += wholesaleMinor ?? 0;
    } else if (row.classification === "UNEVIDENCED_PROVIDER") {
      unevidencedDrawdownMinor += row.customerMinor;
    } else if (exceptions.length < 200) {
      exceptions.push(row);
    }
  }

  /*
   * Cost rows whose transaction does not exist or is not a vend. A cost with no vend behind it is a
   * drawdown attributed to nothing, and it would otherwise be invisible: the query above starts from
   * vends, so it cannot see them.
   */
  const orphans = await q.query(
    `
    SELECT p.reference_id,
           ROUND(COALESCE(p.wholesale_cost, 0) * 100)::bigint AS wholesale_minor
      FROM platform_revenue p
     WHERE p.type = '${BILL_PROVIDER_COST_TYPE}'
       AND NOT EXISTS (
         SELECT 1 FROM transactions t
          WHERE t.id::text = p.reference_id AND t.type IN (${typeList})
       )
     ORDER BY p.id DESC
     LIMIT 100
    `,
  );
  const unmatchedCostRows = orphans.rows.map((r: any) => ({
    referenceId: r.reference_id ?? null,
    wholesaleMinor: Number(r.wholesale_minor ?? 0),
  }));

  // The journal's own position for the float.
  const journal = await q.query(
    `SELECT COALESCE(b.balance_minor, 0)::bigint AS m
       FROM ledger_accounts a LEFT JOIN ledger_account_balances b ON b.account_id = a.id
      WHERE a.code = 'asset:vas_prepaid'`,
  );
  const journalPrepaidMinor = Number(journal.rows[0]?.m ?? 0);

  /*
   * Money INTO the float, from operator attestations. The opening position is summed separately and
   * stays separate for the life of the account: one is a bank transfer somebody made, the other is a
   * declaration of what the float already held, and reporting them as one figure would misstate both.
   */
  const topups = await q
    .query(
      `SELECT COALESCE(SUM(CASE WHEN source <> 'OPENING_POSITION' THEN amount_minor END), 0)::bigint AS topup_minor,
              COALESCE(SUM(CASE WHEN source =  'OPENING_POSITION' THEN amount_minor END), 0)::bigint AS opening_minor,
              count(*)::int AS n
         FROM vas_provider_topup
        WHERE provider = '${PROVIDER_REPORTED_COST_PROVIDER}'`,
    )
    .catch(() => ({ rows: [] as any[] }));
  const recordedTopupMinor = Number(topups.rows[0]?.topup_minor ?? 0);
  const openingPositionMinor = Number(topups.rows[0]?.opening_minor ?? 0);
  const topupCount = Number(topups.rows[0]?.n ?? 0);

  // The authoritative anchor, if one has been taken.
  const snap = await q.query(
    /*
     * `id DESC` as the tiebreaker, not decoration: two snapshots taken in the same transaction share
     * a `now()`, so ordering by the timestamp alone picks between them arbitrarily. The anchor for a
     * money reconciliation must not be a coin flip.
     */
    `SELECT balance_minor::bigint AS m, taken_at
       FROM vas_provider_balance_snapshot
      WHERE provider = '${PROVIDER_REPORTED_COST_PROVIDER}'
      ORDER BY taken_at DESC, id DESC LIMIT 1`,
  ).catch(() => ({ rows: [] as any[] }));
  const providerBalanceMinor = snap.rows[0] ? Number(snap.rows[0].m) : null;
  const providerBalanceTakenAt = snap.rows[0]?.taken_at
    ? new Date(snap.rows[0].taken_at).toISOString()
    : null;

  /*
   * What the journal SHOULD hold, from our own records: everything attested in, less everything drawn
   * out. Before top-ups were recordable this was a one-sided figure and the account could only ever be
   * negative; it is now the full movement.
   *
   * The un-evidenced 9PSB portion is included at the CUSTOMER'S price because that is what the poster
   * credited for those vends — the journal genuinely holds that figure, and excluding it here would
   * report a disagreement that is really a provider data gap. It is reported separately so the
   * distinction is never lost.
   */
  const expectedJournalMinor =
    openingPositionMinor + recordedTopupMinor - (recordedDrawdownMinor + unevidencedDrawdownMinor);
  const journalDisagreesBy = journalPrepaidMinor - expectedJournalMinor;

  const exceptionCount =
    counts.MISSING_COST +
    counts.DUPLICATE_COST +
    counts.REFUNDED_COST_NOT_REVERSED +
    counts.FAILED_WITH_COST +
    unmatchedCostRows.length;

  let status: VasReconciliationStatus;
  let reason: string;
  if (providerBalanceMinor === null) {
    status = "NO_PROVIDER_ANCHOR";
    reason =
      "No VTpass balance snapshot has been taken, so there is no authoritative figure to reconcile " +
      "against. Run the VAS sweep, or GET /api/admin/diag/vas-prepaid, to take one.";
  } else if (exceptionCount > 0) {
    status = "EXCEPTIONS_FOUND";
    reason =
      `${exceptionCount} vend(s) or cost row(s) need a person: ` +
      `${counts.MISSING_COST} missing a provider cost, ${counts.DUPLICATE_COST} with duplicate costs, ` +
      `${counts.REFUNDED_COST_NOT_REVERSED} refunded with the cost still standing, ` +
      `${counts.FAILED_WITH_COST} failed but charged, ${unmatchedCostRows.length} cost row(s) with no vend.`;
  } else if (journalDisagreesBy !== 0) {
    status = "JOURNAL_DISAGREES";
    reason =
      `asset:vas_prepaid is ${journalPrepaidMinor} kobo but our own records imply ` +
      `${expectedJournalMinor} kobo (opening ${openingPositionMinor} + top-ups ${recordedTopupMinor} ` +
      `− drawdown ${recordedDrawdownMinor + unevidencedDrawdownMinor}) — a difference of ` +
      `${journalDisagreesBy}. Every vend matched, so the journal and the records disagree about the ` +
      "same events.";
  } else if (providerBalanceMinor - journalPrepaidMinor !== 0) {
    /*
     * The journal is internally consistent with our records, and still does not match VTpass. That is
     * the honest "something is not recorded" state, and it is a DIFFERENT finding from a vend exception
     * or a journal disagreement: nothing we hold is wrong, something we hold is missing.
     */
    status = "DRAWDOWN_RECONCILED";
    const delta = providerBalanceMinor - journalPrepaidMinor;
    reason =
      `Every vend matches a provider-reported cost and the journal agrees with our records, but VTpass ` +
      `reports ${providerBalanceMinor} kobo while the journal holds ${journalPrepaidMinor} — a ` +
      `difference of ${delta} kobo. ` +
      (topupCount === 0
        ? "No top-ups have been recorded at all, so this is the entire history of money paid into the " +
          "float, including its opening position. Record them to close it."
        : "A top-up or an opening position is unrecorded. Record the missing evidence — this figure is " +
          "never closed by inference.");
  } else {
    status = "RECONCILED";
    reason =
      `The full movement is accounted for: opening ${openingPositionMinor} + top-ups ` +
      `${recordedTopupMinor} − drawdown ${recordedDrawdownMinor + unevidencedDrawdownMinor} equals the ` +
      `journal's ${journalPrepaidMinor} kobo, and that equals the balance VTpass reports. ` +
      (unevidencedDrawdownMinor !== 0
        ? `Note ${unevidencedDrawdownMinor} kobo of that drawdown is 9PSB volume priced from our own ` +
          "catalogue rather than a provider-reported cost, so that portion is accounted for but not evidenced."
        : "");
  }

  return {
    provider: PROVIDER_REPORTED_COST_PROVIDER,
    providerBalanceMinor,
    providerBalanceTakenAt,
    journalPrepaidMinor,
    recordedDrawdownMinor,
    unevidencedDrawdownMinor,
    recordedTopupMinor,
    openingPositionMinor,
    topupCount,
    counts,
    exceptions,
    unmatchedCostRows,
    /*
     * The provider's figure less the journal's. Was `+ journalPrepaidMinor` while the account could
     * only be negative; now that top-ups can bring it positive the comparison has to be a genuine
     * subtraction, or a fully funded float would report double its balance as "unexplained".
     */
    unexplainedDeltaMinor:
      providerBalanceMinor === null ? null : providerBalanceMinor - journalPrepaidMinor,
    status,
    reason,
  };
}

/**
 * Crude positional binding so the same SQL can run through drizzle's `sql.raw` and through a test
 * client. Only used for the parameterless queries above; every value interpolated into those strings
 * is a module constant, never input.
 */
function bindParams(text: string, params: unknown[]): string {
  if (params.length === 0) return text;
  return text.replace(/\$(\d+)/g, (_m, i) => {
    const v = params[Number(i) - 1];
    if (typeof v === "number") return String(v);
    return `'${String(v).replace(/'/g, "''")}'`;
  });
}
