import { and, eq, sql } from "drizzle-orm";

import { ledgerVerificationIncident } from "@workspace/db";

import { db } from "../db";
import { logSecurityEvent } from "../securityTelemetry";
import { recordProviderBalance } from "../migrate_vas_prepaid";
import { PROVIDER_REPORTED_COST_PROVIDER } from "../billProviderCost";
import { reconcileVtpassPrepaid, type VasReconciliation } from "./vtpassReconciliation";
import { captureOpeningPosition, type OpeningCaptureStatus } from "./openingPosition";
import { cutoverPosture, type EvidenceEnvironment } from "./providerCutover";

export interface VasSweepSummary {
  status: VasReconciliation["status"] | "UNAVAILABLE";
  balanceTaken: boolean;
  environment: EvidenceEnvironment;
  cutover: OpeningCaptureStatus;
  cutoverReason: string;
  exceptions: number;
  newIncidents: number;
  errors: number;
}

export const VAS_INCIDENT_KINDS = [
  "VAS_PREPAID_EXCEPTIONS",
  "VAS_PREPAID_JOURNAL_DISAGREES",
  "VAS_PREPAID_NO_ANCHOR",
  "VAS_PREPAID_ENVIRONMENT_MIX",
  "VAS_FLOAT_UNATTESTED_INCREASE",
] as const;

function kindFor(status: VasReconciliation["status"]): (typeof VAS_INCIDENT_KINDS)[number] | null {
  if (status === "EXCEPTIONS_FOUND") return "VAS_PREPAID_EXCEPTIONS";
  if (status === "JOURNAL_DISAGREES") return "VAS_PREPAID_JOURNAL_DISAGREES";
  if (status === "ENVIRONMENT_MIX") return "VAS_PREPAID_ENVIRONMENT_MIX";
  if (status === "NO_PROVIDER_ANCHOR") return "VAS_PREPAID_NO_ANCHOR";
  return null;
}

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

async function clearIncidents(keep: ReadonlySet<string>): Promise<void> {
  for (const kind of VAS_INCIDENT_KINDS) {
    if (keep.has(kind)) continue;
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

export async function sweepVasPrepaid(
  fetchBalance?: () => Promise<number | null>,
): Promise<VasSweepSummary> {
  const posture = cutoverPosture(PROVIDER_REPORTED_COST_PROVIDER);
  const summary: VasSweepSummary = {
    status: "UNAVAILABLE",
    balanceTaken: false,
    environment: posture.effective,
    cutover: "NO_BALANCE",
    cutoverReason: "The sweep did not reach the cutover step.",
    exceptions: 0,
    newIncidents: 0,
    errors: 0,
  };

  let balanceMinor: number | null = null;
  try {
    const fetch = fetchBalance ?? (async () => (await import("../vtpass")).walletBalance());
    const balance = await fetch();
    if (balance !== null && Number.isFinite(balance)) {
      balanceMinor = Math.round(balance * 100);
      const stored = await recordProviderBalance({
        provider: PROVIDER_REPORTED_COST_PROVIDER,
        balanceMinor,
        source: "GET /api/balance",
      });
      summary.balanceTaken = stored.ok;
      summary.environment = stored.environment;
    }
  } catch (e: any) {
    summary.errors += 1;
    console.error(`[VasPrepaid] could not read the VTpass balance: ${e?.message}`);
  }

  try {
    const capture = await captureOpeningPosition({
      provider: PROVIDER_REPORTED_COST_PROVIDER,
      balanceMinor,
      providerResponse: {
        endpoint: "GET /api/balance",
        host: posture.host,
        balance_minor: balanceMinor,
        declared_environment: posture.declared,
        read_at: new Date().toISOString(),
      },
    });
    summary.cutover = capture.status;
    summary.cutoverReason = capture.reason;
    if (capture.status === "CONFLICTING" || capture.status === "FAILED") {
      console.error(`[VasCutover] ${capture.status}: ${capture.reason}`);
    }
  } catch (e: any) {
    summary.errors += 1;
    summary.cutover = "FAILED";
    summary.cutoverReason = String(e?.message ?? e);
    console.error(`[VasCutover] cutover attempt failed: ${e?.message}`);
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

  summary.environment = report.environment;

  const kind = kindFor(report.status);

  const keep = new Set<string>();
  if (kind) keep.add(kind);
  if (report.unattestedIncrease) keep.add("VAS_FLOAT_UNATTESTED_INCREASE");

  try {
    await clearIncidents(keep);
  } catch {
  }

  if (report.unattestedIncrease) {
    const inc = report.unattestedIncrease;
    const detail =
      `The VTpass float rose by ${inc.minor} kobo (${(inc.minor / 100).toFixed(2)} NGN) more than ` +
      `anything we hold evidence for, between ${inc.fromTakenAt} (${inc.fromBalanceMinor} kobo) and ` +
      `${inc.toTakenAt} (${inc.toBalanceMinor} kobo), after allowing for provider-reported drawdown ` +
      `and the ${inc.attestedInWindowMinor} kobo of top-ups attested inside that window. ` +
      "Money arrived that nobody recorded. VTpass has no statement endpoint, so its PROVENANCE " +
      "cannot be established from the provider — and no top-up row is created from this figure, " +
      "because that would fabricate the attestation the row exists to carry. Record the transfer " +
      "with its bank reference via POST /api/admin/vas/topups.";
    try {
      const { isNew } = await recordIncident({
        kind: "VAS_FLOAT_UNATTESTED_INCREASE",
        severity: "high",
        affectedCount: 1,
        amountMinor: inc.minor,
        detail,
        relatedRefs: `${inc.fromTakenAt}..${inc.toTakenAt}`,
      });
      if (isNew) {
        summary.newIncidents += 1;
        logSecurityEvent("vas_float_unattested_increase", {
          severity: "high",
          endpoint: "vas/vtpassSweep",
          details: detail,
        }).catch(() => {});
      }
      console.error(`[VasPrepaid] HIGH VAS_FLOAT_UNATTESTED_INCREASE: ${inc.minor} kobo.`);
    } catch (e: any) {
      summary.errors += 1;
      console.error(`[VasPrepaid] could not record the unattested increase: ${e?.message}`);
    }
  }

  if (!kind) {
    console.log(
      `[VasPrepaid] ${report.environment}/${summary.cutover} ` +
        `${report.status} — ${report.counts.MATCHED} vend(s) matched, drawdown ` +
        `${(report.recordedDrawdownMinor / 100).toFixed(2)} NGN, top-ups ` +
        `${(report.recordedTopupMinor / 100).toFixed(2)} NGN across ${report.topupCount} row(s), ` +
        `delta vs VTpass ` +
        `${report.unexplainedDeltaMinor === null ? "n/a" : (report.unexplainedDeltaMinor / 100).toFixed(2)} NGN.`,
    );
    return summary;
  }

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
