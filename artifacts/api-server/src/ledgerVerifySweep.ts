import { and, eq, sql } from "drizzle-orm";

import { ledgerVerificationIncident } from "@workspace/db";

import { db } from "./db";
import { logSecurityEvent } from "./securityTelemetry";
import { describeVerification, verifyLiveLedger, type LedgerVerification } from "./ledgerVerify";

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
  amountMinor: number | null;
  detail: string;
  relatedRefs: string;
}

export interface LedgerSweepSummary {
  balanced: boolean;
  entryCount: number;
  findings: number;
  newIncidents: number;
  errors: number;
}

function refs(values: Array<string | number>): string {
  return values.slice(0, 50).map(String).join(",");
}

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
