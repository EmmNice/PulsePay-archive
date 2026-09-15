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
import { captureOpeningPosition, type OpeningCaptureStatus } from "./openingPosition";
import { cutoverPosture, type EvidenceEnvironment } from "./providerCutover";

export interface VasSweepSummary {
  status: VasReconciliation["status"] | "UNAVAILABLE";
  balanceTaken: boolean;
  /** Which environment the snapshot and the reconciliation belong to. */
  environment: EvidenceEnvironment;
  /** What the production cutover did this pass. `BLOCKED` in sandbox, and that is the normal case. */
  cutover: OpeningCaptureStatus;
  cutoverReason: string;
  exceptions: number;
  newIncidents: number;
  errors: number;
}

/** Incident kinds this sweep can open. Prefixed so they cannot collide with the ledger's. */
export const VAS_INCIDENT_KINDS = [
  "VAS_PREPAID_EXCEPTIONS",
  "VAS_PREPAID_JOURNAL_DISAGREES",
  "VAS_PREPAID_NO_ANCHOR",
  /**
   * The journal carries float movement from another environment. Separate from a plain journal
   * disagreement because no amount of recording production evidence resolves it — the remedy is a
   * decision about whether the foreign entries should be reversed.
   */
  "VAS_PREPAID_ENVIRONMENT_MIX",
  /**
   * The float rose without an attested top-up behind it. Its own kind because it is the one finding
   * whose resolution is a person supplying a bank reference, and because it can coexist with an
   * otherwise clean reconciliation — so it must not be crowded out by the status-derived incident.
   */
  "VAS_FLOAT_UNATTESTED_INCREASE",
] as const;

function kindFor(status: VasReconciliation["status"]): (typeof VAS_INCIDENT_KINDS)[number] | null {
  if (status === "EXCEPTIONS_FOUND") return "VAS_PREPAID_EXCEPTIONS";
  if (status === "JOURNAL_DISAGREES") return "VAS_PREPAID_JOURNAL_DISAGREES";
  if (status === "ENVIRONMENT_MIX") return "VAS_PREPAID_ENVIRONMENT_MIX";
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

/**
 * Close any OPEN incident for a kind that is now clean, so the worklist reflects reality.
 *
 * Takes a SET of kinds to keep rather than a single one, because the unattested-increase finding is
 * independent of the status-derived kind and can be open alongside it. With a single `except` the two
 * would take turns resolving each other on alternating passes, which is worse than either alone: the
 * worklist would churn and a real finding would keep disappearing.
 */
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

/**
 * Take a fresh VTpass balance, reconcile against it, and raise at most one alert per incident.
 *
 * `fetchBalance` is injected so the sweep is testable without a network, and so a caller that already
 * has a balance in hand does not have to fetch a second time.
 */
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

  /*
   * The anchor first. A failure here is not fatal: the reconciliation still runs and reports
   * NO_PROVIDER_ANCHOR, which is the honest outcome — better than reconciling against a figure that
   * is hours old without saying so.
   */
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

  /*
   * ── THE CUTOVER ─────────────────────────────────────────────────────────────────────────────────
   *
   * Attempted on every pass, and it is a no-op on all but one of them for the whole life of the float:
   * BLOCKED while the deployment is sandbox, CAPTURED exactly once when it first runs as declared
   * production, ALREADY_PINNED forever after. Idempotency is enforced in the database, so running it
   * hourly is safe rather than merely convenient — a partial failure retries into the same row.
   *
   * Placed after the snapshot and BEFORE the reconciliation so that the pass which pins the opening
   * position also reports the reconciliation that opening position makes possible, instead of leaving
   * a stale NO_PROVIDER_ANCHOR or an unexplained delta for another hour.
   *
   * Deliberately not wrapped in an `if (production)` here: the gate lives in `captureOpeningPosition`,
   * where it is tested directly, and duplicating it as a caller-side condition would create a second
   * place for the rule to drift.
   */
  try {
    const capture = await captureOpeningPosition({
      provider: PROVIDER_REPORTED_COST_PROVIDER,
      balanceMinor,
      /*
       * The evidence stored on the row. `GET /api/balance` is the call, the resolved host is what
       * answered, and the balance is what it said — that triple is what makes the figure defensible
       * later without a human attestation behind it.
       */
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

  /*
   * The unattested increase is raised INDEPENDENTLY of the status-derived kind, because it is not a
   * status: the float can rise without evidence while every vend still matches its cost and the
   * journal still agrees with our records. Folding it into the status would mean either losing it
   * whenever something else was also wrong, or promoting it over findings that involve customer money.
   */
  const keep = new Set<string>();
  if (kind) keep.add(kind);
  if (report.unattestedIncrease) keep.add("VAS_FLOAT_UNATTESTED_INCREASE");

  try {
    await clearIncidents(keep);
  } catch {
    /* clearing is best-effort; the findings below matter more */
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
