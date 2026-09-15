/**
 * The ledger verification sweep — verify the journal, record findings, alarm once.
 * ═════════════════════════════════════════════════════════════════════════════
 *
 * `ledgerVerify.ts` computes the six checks. This module is the operational half: turning a
 * failed check into a work item a person will actually see.
 *
 * ## Why this exists
 *
 * Verification ran exactly once, at boot, and a discrepancy produced a single `logger.error`.
 * That is the same shape as the failure the whole journal was built to end: the ₦5,000
 * continuity break sat open for five days because nothing turned it into a work item. A book of
 * record that is checked once per deploy is not being checked.
 *
 * ## What it will not do
 *
 * It writes no balance, moves no money, and resolves nothing — the same constraint the wallet
 * drift sweep documents, for the same reason. `verifyLedger` is read-only and this only records
 * what it returned. Remediation goes through the existing dual-controlled balance adjustment.
 *
 * ## One incident per kind, and one alert per incident
 *
 * Two separate problems, both solved by the partial unique index on the incident table:
 *
 *   1. **Repetition.** An unresolved discrepancy is re-found on every pass. An alert that
 *      repeats itself is one people learn to close unread, so the security event is raised only
 *      when the incident row is NEW; later passes refresh the observed figures and bump
 *      `check_count`.
 *
 *   2. **Replicas.** Every app instance runs every scheduled job — there is no leader election
 *      anywhere in this repository — so N instances find the same discrepancy simultaneously.
 *      `alertCoalescing` in securityTelemetry is per-process and cannot dedupe across them. The
 *      database index can: `onConflictDoNothing` means exactly one instance sees `isNew`.
 *
 * ## Why not `scheduleCronJob`
 *
 * `cron-utils.scheduleCronJob` caps every job at 60 seconds via `executeWithTimeout`, which does
 * not cancel the work — it resolves null and leaves it running unobserved. `verifyLedger` runs
 * six aggregates, two of them full scans of `ledger_entries`, so it grows with journal size and
 * will eventually exceed that. The wallet and card drift sweeps use a bare `setInterval` for
 * exactly this reason; this follows them.
 */
import { and, eq, sql } from "drizzle-orm";

import { ledgerVerificationIncident } from "@workspace/db";

import { db } from "./db";
import { logSecurityEvent } from "./securityTelemetry";
import { describeVerification, verifyLiveLedger, type LedgerVerification } from "./ledgerVerify";

/**
 * The invariants this sweep can report, each its own incident and its own investigation.
 *
 * Severity follows the house rule — `critical` means value PulsePay does not have or money a
 * customer is provably owed with no automated path to resolve it; `high` means wrong and
 * material but with no live route to loss:
 *
 *   · TRIAL_BALANCE_CORRUPT — debits do not equal credits. The book is not a book. Nothing
 *     should be able to produce this, because every write goes through `ledger_post_pair`,
 *     which only ever writes balanced pairs — so if it ever fires, something wrote entries
 *     directly and the journal cannot be trusted at all.
 *   · ONE_LEGGED_TRANSFER — `liability:internal_clearing` is non-zero, meaning an internal
 *     transfer posted one leg and not the other: money left one customer and reached nobody.
 *   · NEGATIVE_CUSTOMER_BALANCE — a derived customer position is below zero. The spendable
 *     balance is protected independently by a CHECK constraint, so this is not a customer
 *     overdraft; it means the journal is missing history for that wallet.
 *   · WALLET_DISAGREEMENT — the journal and `wallets.balance` disagree for a wallet. This is
 *     the check that would have caught the ₦5,000 break on the day it happened.
 *   · CACHE_DRIFT — the balance cache disagrees with the entries that built it.
 *   · UNPOSTABLE_ROWS — rows the poster could not place, excluding those merely awaiting
 *     settlement. The journal is knowingly short by a nameable amount.
 *   · BALANCE_WITHOUT_JOURNAL — the Phase 2 stage 1 constraint caught a transaction that moved a
 *     customer balance without moving the journal with it. In REPORT mode that transaction
 *     COMMITTED, which is why this is critical rather than informational: it is the one finding here
 *     that names a specific write which should have been impossible.
 */
export const LEDGER_INCIDENT_KINDS = [
  "TRIAL_BALANCE_CORRUPT",
  "ONE_LEGGED_TRANSFER",
  "NEGATIVE_CUSTOMER_BALANCE",
  "WALLET_DISAGREEMENT",
  "CACHE_DRIFT",
  "UNPOSTABLE_ROWS",
  "BALANCE_WITHOUT_JOURNAL",
] as const;

export type LedgerIncidentKind = (typeof LEDGER_INCIDENT_KINDS)[number];

export interface LedgerFinding {
  kind: LedgerIncidentKind;
  severity: "high" | "critical";
  affectedCount: number;
  /** Signed kobo, or null where the finding is not an amount. */
  amountMinor: number | null;
  detail: string;
  /** Account codes or wallet ids, capped. Never amounts. */
  relatedRefs: string;
}

export interface LedgerSweepSummary {
  balanced: boolean;
  entryCount: number;
  findings: number;
  newIncidents: number;
  errors: number;
}

/** Join a list of refs for an investigator, capped so this never becomes a data dump. */
function refs(values: Array<string | number>): string {
  return values.slice(0, 50).map(String).join(",");
}

/**
 * Turn a verification result into zero or more findings.
 *
 * Pure — no database, no alerting — so the mapping from "what the journal said" to "what a
 * person is told" is directly testable without a live ledger. This mirrors the split between
 * `wallet/balanceDrift.ts` (rules) and `wallet/driftSweep.ts` (I/O).
 */
export function findingsFrom(v: LedgerVerification): LedgerFinding[] {
  const found: LedgerFinding[] = [];

  if (v.authorityViolations.length > 0) {
    const total = v.authorityViolations.reduce((a, x) => a + x.differenceMinor, 0);
    found.push({
      kind: "BALANCE_WITHOUT_JOURNAL",
      severity: "critical",
      affectedCount: v.authorityViolations.length,
      amountMinor: total,
      detail:
        `${v.authorityViolations.length} wallet(s) whose balance changed without a matching journal ` +
        `entry, ${total} kobo net. The Phase 2 stage 1 constraint caught these; in REPORT mode the ` +
        `offending transaction COMMITTED, so a specific write moved customer money without ` +
        `journalling it. Each row in ledger_authority_violation names the wallet.`,
      relatedRefs: refs(v.authorityViolations.map((x) => x.walletId)),
    });
  }

  if (v.trialBalanceMinor !== 0) {
    found.push({
      kind: "TRIAL_BALANCE_CORRUPT",
      severity: "critical",
      affectedCount: 1,
      amountMinor: v.trialBalanceMinor,
      detail:
        `Debits minus credits is ${v.trialBalanceMinor} kobo across ${v.entryCount} entries, ` +
        `and must be exactly 0. Every write goes through ledger_post_pair, which only writes ` +
        `balanced pairs, so entries have been written by something else.`,
      relatedRefs: "",
    });
  }

  if (v.internalClearingMinor !== 0) {
    found.push({
      kind: "ONE_LEGGED_TRANSFER",
      severity: "critical",
      affectedCount: 1,
      amountMinor: v.internalClearingMinor,
      detail:
        `liability:internal_clearing holds ${v.internalClearingMinor} kobo and must net to 0. ` +
        `An internal transfer posted one leg and not the other, so money left one customer ` +
        `and reached nobody.`,
      relatedRefs: "liability:internal_clearing",
    });
  }

  if (v.negativeCustomerBalances.length > 0) {
    const worstMinor = Math.min(...v.negativeCustomerBalances.map((n) => n.balanceMinor));
    found.push({
      kind: "NEGATIVE_CUSTOMER_BALANCE",
      severity: "critical",
      affectedCount: v.negativeCustomerBalances.length,
      amountMinor: worstMinor,
      detail:
        `${v.negativeCustomerBalances.length} derived customer position(s) are below zero, ` +
        `the worst at ${worstMinor} kobo. The spendable balance is protected separately by a ` +
        `CHECK constraint, so this is missing journal history rather than a customer overdraft.`,
      relatedRefs: refs(v.negativeCustomerBalances.map((n) => n.code)),
    });
  }

  if (v.walletDisagreements.length > 0) {
    const total = v.walletDisagreements.reduce((a, w) => a + w.differenceMinor, 0);
    found.push({
      kind: "WALLET_DISAGREEMENT",
      severity: "critical",
      affectedCount: v.walletDisagreements.length,
      amountMinor: total,
      detail:
        `${v.walletDisagreements.length} wallet(s) whose stored balance does not equal the ` +
        `journal's derived balance, ${total} kobo net. This is the check that identifies money ` +
        `that moved without a record.`,
      relatedRefs: refs(v.walletDisagreements.map((w) => w.walletId)),
    });
  }

  if (v.cacheDisagreements.length > 0) {
    found.push({
      kind: "CACHE_DRIFT",
      severity: "high",
      affectedCount: v.cacheDisagreements.length,
      amountMinor: null,
      detail:
        `${v.cacheDisagreements.length} ledger account(s) whose cached balance disagrees with ` +
        `the entries that built it. The entries are authoritative, so this is a stale cache ` +
        `rather than lost money — but every guard that reads the cache is now reading a wrong ` +
        `number.`,
      relatedRefs: refs(v.cacheDisagreements.map((c) => c.code)),
    });
  }

  /*
   * `awaiting_settlement` is excluded deliberately: such a row has correctly not moved money
   * yet and is re-posted when it settles. Everything else means the journal is short.
   */
  const unresolved = v.skippedTransactions.filter((s) => s.reason !== "awaiting_settlement");
  if (unresolved.length > 0) {
    const rows = unresolved.reduce((a, s) => a + s.count, 0);
    const minor = unresolved.reduce((a, s) => a + s.totalMinor, 0);
    found.push({
      kind: "UNPOSTABLE_ROWS",
      severity: "high",
      affectedCount: rows,
      amountMinor: minor,
      detail:
        `${rows} transaction row(s) could not be journalled, worth ${minor} kobo: ` +
        `${unresolved.map((s) => `${s.reason}=${s.count}`).join(", ")}. The journal is short ` +
        `by that much and the rows are listed in ledger_skipped_transactions.`,
      relatedRefs: refs(unresolved.map((s) => s.reason)),
    });
  }

  return found;
}

/**
 * Record one finding. Returns whether this opened a NEW incident.
 *
 * Identical in shape to `recordDrift` in the wallet sweep: insert, and if the partial unique
 * index refused it because an OPEN incident already exists, refresh the observed figures and
 * count the observation. `status` and `first_detected_at` are left alone — only a human closes
 * one of these, and the age of a discrepancy is part of how serious it is.
 */
async function recordFinding(
  finding: LedgerFinding,
  entryCount: number,
): Promise<{ isNew: boolean }> {
  const values = {
    kind: finding.kind,
    severity: finding.severity,
    affectedCount: finding.affectedCount,
    amountMinor: finding.amountMinor === null ? null : String(finding.amountMinor),
    entryCount,
    detail: finding.detail,
    relatedRefs: finding.relatedRefs,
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
      entryCount: values.entryCount,
      detail: values.detail,
      relatedRefs: values.relatedRefs,
      lastCheckedAt: new Date(),
      checkCount: sql`${ledgerVerificationIncident.checkCount} + 1`,
    })
    .where(
      and(
        eq(ledgerVerificationIncident.kind, finding.kind),
        eq(ledgerVerificationIncident.status, "OPEN"),
      ),
    );
  return { isNew: false };
}

/**
 * Verify the live journal and turn every failed invariant into a work item.
 *
 * Never throws: a detector that can take the process down is worse than no detector. Errors are
 * counted into the summary and logged.
 */
export async function sweepLedgerVerification(): Promise<LedgerSweepSummary> {
  const summary: LedgerSweepSummary = {
    balanced: false,
    entryCount: 0,
    findings: 0,
    newIncidents: 0,
    errors: 0,
  };

  let verification: LedgerVerification;
  try {
    verification = await verifyLiveLedger();
  } catch (e: any) {
    summary.errors += 1;
    console.error(`[LedgerVerify] could not run: ${e?.message}`);
    return summary;
  }

  summary.balanced = verification.balanced;
  summary.entryCount = verification.entryCount;

  const findings = findingsFrom(verification);
  summary.findings = findings.length;

  for (const finding of findings) {
    try {
      const { isNew } = await recordFinding(finding, verification.entryCount);
      if (!isNew) continue;
      summary.newIncidents += 1;

      logSecurityEvent("ledger_verification_failed", {
        severity: finding.severity,
        endpoint: "ledgerVerifySweep",
        details:
          `${finding.kind}: ${finding.detail}` +
          (finding.relatedRefs ? ` Affected: ${finding.relatedRefs}.` : "") +
          ` Nothing has been changed — this needs a person. Full state: Admin → GET /api/admin/diag/ledger.`,
      }).catch(() => {});
      console.error(`[LedgerVerify] ${finding.severity.toUpperCase()} ${finding.kind}: ${finding.detail}`);
    } catch (e: any) {
      summary.errors += 1;
      console.error(`[LedgerVerify] could not record ${finding.kind}: ${e?.message}`);
    }
  }

  if (findings.length === 0) {
    console.log(`[LedgerVerify] ${describeVerification(verification)}`);
  } else {
    console.log(
      `[LedgerVerify] ${findings.length} finding(s), ${summary.newIncidents} new: ` +
        findings.map((f) => f.kind).join(", "),
    );
  }
  return summary;
}
