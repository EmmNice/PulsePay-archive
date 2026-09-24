import { sql } from "drizzle-orm";

import { db } from "../db";
import { BILL_PROVIDER_COST_TYPE, PROVIDER_REPORTED_COST_PROVIDER } from "../billProviderCost";
import { cutoverPosture, type EvidenceEnvironment } from "./providerCutover";

export const VAS_VEND_TYPES = ["airtime", "data", "cable", "electricity", "subscription"] as const;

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
  customerMinor: number;
  wholesaleMinor: number | null;
  costRowCount: number;
  providerReference: string | null;
  refunded: boolean;
  classification: VasVendClass;
}

export interface VasReconciliation {
  provider: string;
  environment: EvidenceEnvironment;
  providerBalanceMinor: number | null;
  providerBalanceTakenAt: string | null;
  foreignEnvironmentTopupMinor: number;
  foreignEnvironmentTopupCount: number;
  openingPositionPinned: boolean;
  unattestedIncrease: {
    minor: number;
    fromBalanceMinor: number;
    toBalanceMinor: number;
    fromTakenAt: string;
    toTakenAt: string;
    attestedInWindowMinor: number;
  } | null;
  journalPrepaidMinor: number;
  recordedDrawdownMinor: number;
  unevidencedDrawdownMinor: number;
  recordedTopupMinor: number;
  openingPositionMinor: number;
  topupCount: number;
  counts: Record<VasVendClass, number>;
  exceptions: VasVendRow[];
  unmatchedCostRows: Array<{ referenceId: string | null; wholesaleMinor: number }>;
  unexplainedDeltaMinor: number | null;
  status: VasReconciliationStatus;
  reason: string;
}

export type VasReconciliationStatus =
  | "RECONCILED"
  | "DRAWDOWN_RECONCILED"
  | "EXCEPTIONS_FOUND"
  | "JOURNAL_DISAGREES"
  | "ENVIRONMENT_MIX"
  | "NO_PROVIDER_ANCHOR";

const EMPTY_COUNTS: Record<VasVendClass, number> = {
  MATCHED: 0,
  MISSING_COST: 0,
  DUPLICATE_COST: 0,
  REFUNDED_COST_NOT_REVERSED: 0,
  FAILED_WITH_COST: 0,
  UNEVIDENCED_PROVIDER: 0,
};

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

export async function reconcileVtpassPrepaid(
  dbq?: Queryable,
  environment?: EvidenceEnvironment,
): Promise<VasReconciliation> {
  const q: Queryable =
    dbq ??
    ({
      async query(text: string, params?: unknown[]) {
        const r: any = await db.execute(sql.raw(bindParams(text, params ?? [])));
        return { rows: (r?.rows ?? r) as any[] };
      },
    } as Queryable);

  const requested = environment ?? cutoverPosture(PROVIDER_REPORTED_COST_PROVIDER).effective;
  const env: EvidenceEnvironment =
    requested === "live" || requested === "sandbox" || requested === "unknown"
      ? requested
      : "unknown";

  const typeList = VAS_VEND_TYPES.map((t) => `'${t}'`).join(",");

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

  const journal = await q.query(
    `SELECT COALESCE(b.balance_minor, 0)::bigint AS m
       FROM ledger_accounts a LEFT JOIN ledger_account_balances b ON b.account_id = a.id
      WHERE a.code = 'asset:vas_prepaid'`,
  );
  const journalPrepaidMinor = Number(journal.rows[0]?.m ?? 0);

  const topups = await q
    .query(
      `SELECT COALESCE(SUM(CASE WHEN environment = '${env}' AND source <> 'OPENING_POSITION'
                                THEN amount_minor END), 0)::bigint AS topup_minor,
              COALESCE(SUM(CASE WHEN environment = '${env}' AND source =  'OPENING_POSITION'
                                THEN amount_minor END), 0)::bigint AS opening_minor,
              COALESCE(SUM(CASE WHEN environment = '${env}' THEN 1 ELSE 0 END), 0)::int AS n,
              COALESCE(SUM(CASE WHEN environment = '${env}' AND source = 'OPENING_POSITION'
                                THEN 1 ELSE 0 END), 0)::int AS opening_rows,
              COALESCE(SUM(CASE WHEN environment <> '${env}' THEN amount_minor END), 0)::bigint
                AS foreign_minor,
              COALESCE(SUM(CASE WHEN environment <> '${env}' THEN 1 ELSE 0 END), 0)::int AS foreign_rows
         FROM vas_provider_topup
        WHERE provider = '${PROVIDER_REPORTED_COST_PROVIDER}'`,
    )
    .catch(() => ({ rows: [] as any[] }));
  const recordedTopupMinor = Number(topups.rows[0]?.topup_minor ?? 0);
  const openingPositionMinor = Number(topups.rows[0]?.opening_minor ?? 0);
  const topupCount = Number(topups.rows[0]?.n ?? 0);
  const openingPositionPinned = Number(topups.rows[0]?.opening_rows ?? 0) > 0;
  const foreignEnvironmentTopupMinor = Number(topups.rows[0]?.foreign_minor ?? 0);
  const foreignEnvironmentTopupCount = Number(topups.rows[0]?.foreign_rows ?? 0);

  const snap = await q.query(
    `SELECT balance_minor::bigint AS m, taken_at
       FROM vas_provider_balance_snapshot
      WHERE provider = '${PROVIDER_REPORTED_COST_PROVIDER}'
        AND environment = '${env}'
      ORDER BY taken_at DESC, id DESC LIMIT 1`,
  ).catch(() => ({ rows: [] as any[] }));
  const providerBalanceMinor = snap.rows[0] ? Number(snap.rows[0].m) : null;
  const providerBalanceTakenAt = snap.rows[0]?.taken_at
    ? new Date(snap.rows[0].taken_at).toISOString()
    : null;

  const window = await q
    .query(
      `WITH snaps AS (
         SELECT balance_minor, taken_at,
                ROW_NUMBER() OVER (ORDER BY taken_at DESC, id DESC) AS rn
           FROM vas_provider_balance_snapshot
          WHERE provider = '${PROVIDER_REPORTED_COST_PROVIDER}'
            AND environment = '${env}'
       ),
       bounds AS (
         SELECT (SELECT balance_minor FROM snaps WHERE rn = 2) AS from_minor,
                (SELECT taken_at      FROM snaps WHERE rn = 2) AS from_at,
                (SELECT balance_minor FROM snaps WHERE rn = 1) AS to_minor,
                (SELECT taken_at      FROM snaps WHERE rn = 1) AS to_at
       )
       SELECT b.from_minor, b.from_at, b.to_minor, b.to_at,
              COALESCE((
                SELECT ROUND(SUM(COALESCE(p.wholesale_cost, 0)) * 100)::bigint
                  FROM platform_revenue p
                  JOIN transactions t ON t.id::text = p.reference_id
                 WHERE p.type = '${BILL_PROVIDER_COST_TYPE}'
                   AND t.bill_provider = '${PROVIDER_REPORTED_COST_PROVIDER}'
                   AND p.created_at >  b.from_at
                   AND p.created_at <= b.to_at
              ), 0)::bigint AS drawdown_minor,
              COALESCE((
                SELECT SUM(amount_minor)
                  FROM vas_provider_topup
                 WHERE provider = '${PROVIDER_REPORTED_COST_PROVIDER}'
                   AND environment = '${env}'
                   AND source <> 'OPENING_POSITION'
                   AND occurred_at >  b.from_at
                   AND occurred_at <= b.to_at
              ), 0)::bigint AS attested_minor
         FROM bounds b
        WHERE b.from_at IS NOT NULL AND b.to_at IS NOT NULL`,
    )
    .catch(() => ({ rows: [] as any[] }));

  let unattestedIncrease: VasReconciliation["unattestedIncrease"] = null;
  const w = window.rows[0];
  if (w && w.from_at && w.to_at) {
    const fromMinor = Number(w.from_minor);
    const toMinor = Number(w.to_minor);
    const drawdown = Number(w.drawdown_minor ?? 0);
    const attested = Number(w.attested_minor ?? 0);
    const expectedTo = fromMinor - drawdown + attested;
    const discrepancy = toMinor - expectedTo;
    if (discrepancy > 0) {
      unattestedIncrease = {
        minor: discrepancy,
        fromBalanceMinor: fromMinor,
        toBalanceMinor: toMinor,
        fromTakenAt: new Date(w.from_at).toISOString(),
        toTakenAt: new Date(w.to_at).toISOString(),
        attestedInWindowMinor: attested,
      };
    }
  }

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
      `No VTpass balance snapshot has been taken for the "${env}" environment, so there is no ` +
      "authoritative figure to reconcile against. Run the VAS sweep, or GET " +
      "/api/admin/diag/vas-prepaid, to take one." +
      (env === "live"
        ? ""
        : ` This deployment is not declared production, so any snapshot it takes describes the ${env} ` +
          "system and is never used as production evidence.");
  } else if (foreignEnvironmentTopupMinor !== 0) {
    status = "ENVIRONMENT_MIX";
    reason =
      `${foreignEnvironmentTopupCount} top-up row(s) totalling ${foreignEnvironmentTopupMinor} kobo ` +
      `belong to a different environment than this deployment ("${env}"), and the journal has no ` +
      "environment dimension — so asset:vas_prepaid already carries movement from another system. " +
      "Those rows are NOT netted off and NOT counted as evidence here: including them would balance " +
      "this float with data from another, and excluding them silently would report a gap with no " +
      "stated cause. A person must decide whether the foreign entries should be reversed out of the " +
      "journal before this float can reconcile.";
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
    status = "DRAWDOWN_RECONCILED";
    const delta = providerBalanceMinor - journalPrepaidMinor;
    reason =
      `Every vend matches a provider-reported cost and the journal agrees with our records, but VTpass ` +
      `reports ${providerBalanceMinor} kobo while the journal holds ${journalPrepaidMinor} — a ` +
      `difference of ${delta} kobo. ` +
      (!openingPositionPinned
        ? `No opening position has been pinned for the "${env}" environment, so the float's starting ` +
          "point is not in the books and this difference includes all of it. " +
          (env === "live"
            ? "The cutover captures it automatically on the next sweep from VTpass's own reported " +
              "balance."
            : "It will NOT be captured here: this deployment is not declared production, and a " +
              "sandbox balance is never used as the production opening position.")
        : topupCount === 0
          ? "No top-ups have been recorded at all, so this is the entire history of money paid into " +
            "the float. Record them to close it."
          : "A top-up is unrecorded. Record the missing evidence — this figure is never closed by " +
            "inference.");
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
    environment: env,
    foreignEnvironmentTopupMinor,
    foreignEnvironmentTopupCount,
    openingPositionPinned,
    unattestedIncrease,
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
    unexplainedDeltaMinor:
      providerBalanceMinor === null ? null : providerBalanceMinor - journalPrepaidMinor,
    status,
    reason,
  };
}

function bindParams(text: string, params: unknown[]): string {
  if (params.length === 0) return text;
  return text.replace(/\$(\d+)/g, (_m, i) => {
    const v = params[Number(i) - 1];
    if (typeof v === "number") return String(v);
    return `'${String(v).replace(/'/g, "''")}'`;
  });
}
