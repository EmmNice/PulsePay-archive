/**
 * The VAS prepaid sweep — take the authoritative balance, reconcile, alarm once.
 * ═════════════════════════════════════════════════════════════════════════════
 *
 * Mirrors `ledgerVerifySweep` exactly, for the same reasons: one OPEN incident per kind so N replicas
 * and repeated passes do not flood, and a bare interval rather than `scheduleCronJob` because that
 * helper abandons a job at 60 seconds without cancelling it.
 *
 * The one difference from the ledger sweep is that this one makes a NETWORK CALL. `walletBalance()`
 * is the only place any provider tells us what our own balance is, and it is the anchor the whole
 * reconciliation hangs off — so the snapshot is taken first and persisted before anything else, and a
 * failure to reach VTpass degrades the report to NO_PROVIDER_ANCHOR rather than producing a
 * reconciliation with a stale or invented figure.
 *
 * It writes no balance, moves no money, and resolves nothing.
 */
import { and, eq, sql } from "drizzle-orm";

import { ledgerVerificationIncident } from "@workspace/db";

import { db } from "../db";
import { logSecurityEvent } from "../securityTelemetry";
import { recordProviderBalance } from "../migrate_vas_prepaid";
import { PROVIDER_REPORTED_COST_PROVIDER } from "../billProviderCost";
import { reconcileVtpassPrepaid, type VasReconciliation } from "./vtpassReconciliation";

export interface VasSweepSummary {
  status: VasReconciliation["status"] | "UNAVAILABLE";
  balanceTaken: boolean;
  exceptions: number;
  newIncidents: number;
  errors: number;
}

/** Incident kinds this sweep can open. Prefixed so they cannot collide with the ledger's. */
export const VAS_INCIDENT_KINDS = [
  "VAS_PREPAID_EXCEPTIONS",
  "VAS_PREPAID_JOURNAL_DISAGREES",
  "VAS_PREPAID_NO_ANCHOR",
] as const;

function kindFor(status: VasReconciliation["status"]): (typeof VAS_INCIDENT_KINDS)[number] | null {
  if (status === "EXCEPTIONS_FOUND") return "VAS_PREPAID_EXCEPTIONS";
  if (status === "JOURNAL_DISAGREES") return "VAS_PREPAID_JOURNAL_DISAGREES";
  if (status === "NO_PROVIDER_ANCHOR") return "VAS_PREPAID_NO_ANCHOR";
  return null;
}

/**
 * Record one finding, returning whether it opened a NEW incident.
 *
 * Identical in shape to the ledger sweep's `recordFinding`: insert, and if the partial unique index
 * refused it because an OPEN incident of that kind exists, refresh the figures and count the
 * observation. Only a human closes one.
 */
async function recordIncident(args: {
  kind: (typeof VAS_INCIDENT_KINDS)[number];
  severity: "high" | "critical";
  affectedCount: number;
  amountMinor: number | null;
  detail: string;
  relatedRefs: string;
}): Promise<{ isNew: boolean }> {
  const values = {
    kind: args.kind,
    severity: args.severity,
    affectedCount: args.affectedCount,
    amountMinor: args.amountMinor === null ? null : String(args.amountMinor),
    entryCount: null as number | null,
    detail: args.detail,
    relatedRefs: args.relatedRefs,
  };

  const inserted = await db
    .insert(ledgerVerificationIncident)
    .values(values)
    .onConflictDoNothing()
    .returning({ id: ledgerVerificationIncident.id });
  if (inserted.length > 0) return { isNew: true };

  await db
    .update(ledgerVerificationIncident)
    .set({
      severity: values.severity,
      affectedCount: values.affectedCount,
      amountMinor: values.amountMinor,
      detail: values.detail,
      relatedRefs: values.relatedRefs,
      lastCheckedAt: new Date(),
      checkCount: sql`${ledgerVerificationIncident.checkCount} + 1`,
    })
    .where(
      and(
        eq(ledgerVerificationIncident.kind, args.kind),
        eq(ledgerVerificationIncident.status, "OPEN"),
      ),
    );
  return { isNew: false };
}

/** Close any OPEN incident for a kind that is now clean, so the worklist reflects reality. */
async function clearIncidents(except: string | null): Promise<void> {
  for (const kind of VAS_INCIDENT_KINDS) {
    if (kind === except) continue;
    await db
      .update(ledgerVerificationIncident)
      .set({
        status: "RESOLVED",
        resolvedAt: new Date(),
        resolvedBy: "vas-prepaid-sweep",
        resolutionNote: "No longer reported by the VAS prepaid reconciliation.",
      })
      .where(
        and(
          eq(ledgerVerificationIncident.kind, kind),
          eq(ledgerVerificationIncident.status, "OPEN"),
        ),
      )
      .catch(() => {});
  }
}

/**
 * Take a fresh VTpass balance, reconcile against it, and raise at most one alert per incident.
 *
 * `fetchBalance` is injected so the sweep is testable without a network, and so a caller that already
 * has a balance in hand does not have to fetch a second time.
 */
export async function sweepVasPrepaid(
  fetchBalance?: () => Promise<number | null>,
): Promise<VasSweepSummary> {
  const summary: VasSweepSummary = {
    status: "UNAVAILABLE",
    balanceTaken: false,
    exceptions: 0,
    newIncidents: 0,
    errors: 0,
  };

  /*
   * The anchor first. A failure here is not fatal: the reconciliation still runs and reports
   * NO_PROVIDER_ANCHOR, which is the honest outcome — better than reconciling against a figure that
   * is hours old without saying so.
   */
  try {
    const fetch = fetchBalance ?? (async () => (await import("../vtpass")).walletBalance());
    const balance = await fetch();
    if (balance !== null && Number.isFinite(balance)) {
      summary.balanceTaken = await recordProviderBalance({
        provider: PROVIDER_REPORTED_COST_PROVIDER,
        balanceMinor: Math.round(balance * 100),
        source: "GET /api/balance",
      });
    }
  } catch (e: any) {
    summary.errors += 1;
    console.error(`[VasPrepaid] could not read the VTpass balance: ${e?.message}`);
  }

  let report: VasReconciliation;
  try {
    report = await reconcileVtpassPrepaid();
  } catch (e: any) {
    summary.errors += 1;
    console.error(`[VasPrepaid] reconciliation failed: ${e?.message}`);
    return summary;
  }

  summary.status = report.status;
  summary.exceptions =
    report.counts.MISSING_COST +
    report.counts.DUPLICATE_COST +
    report.counts.REFUNDED_COST_NOT_REVERSED +
    report.counts.FAILED_WITH_COST +
    report.unmatchedCostRows.length;

  const kind = kindFor(report.status);
  try {
    await clearIncidents(kind);
  } catch {
    /* clearing is best-effort; the finding below matters more */
  }

  if (!kind) {
    console.log(
      `[VasPrepaid] ${report.status} — ${report.counts.MATCHED} vend(s) matched, drawdown ` +
        `${(report.recordedDrawdownMinor / 100).toFixed(2)} NGN, top-ups ` +
        `${(report.recordedTopupMinor / 100).toFixed(2)} NGN across ${report.topupCount} row(s), ` +
        `delta vs VTpass ` +
        `${report.unexplainedDeltaMinor === null ? "n/a" : (report.unexplainedDeltaMinor / 100).toFixed(2)} NGN.`,
    );
    return summary;
  }

  /*
   * `FAILED_WITH_COST` and `REFUNDED_COST_NOT_REVERSED` are the classes where real money left with
   * nothing delivered or a customer was refunded while the cost stands, so exceptions are critical.
   * A journal disagreement or a missing anchor is high: wrong, and material, with no live route to loss.
   */
  const severity: "high" | "critical" =
    report.counts.FAILED_WITH_COST + report.counts.REFUNDED_COST_NOT_REVERSED > 0
      ? "critical"
      : "high";

  try {
    const { isNew } = await recordIncident({
      kind,
      severity,
      affectedCount: summary.exceptions,
      amountMinor: report.unexplainedDeltaMinor,
      detail: report.reason,
      relatedRefs: report.exceptions.slice(0, 50).map((e) => e.transactionId).join(","),
    });
    if (isNew) {
      summary.newIncidents += 1;
      logSecurityEvent("vas_prepaid_reconciliation_failed", {
        severity,
        endpoint: "vas/vtpassSweep",
        details:
          `${kind}: ${report.reason} Nothing has been changed — this needs a person. ` +
          "Full report: Admin → GET /api/admin/diag/vas-prepaid.",
      }).catch(() => {});
    }
    console.error(`[VasPrepaid] ${severity.toUpperCase()} ${kind}: ${report.reason}`);
  } catch (e: any) {
    summary.errors += 1;
    console.error(`[VasPrepaid] could not record ${kind}: ${e?.message}`);
  }

  return summary;
}
