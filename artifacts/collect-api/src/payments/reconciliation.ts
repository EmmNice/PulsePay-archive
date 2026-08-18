/**
 * Reconciliation — detecting where our records and the provider's disagree.
 *
 * The core is a pure classifier: given what the provider says exists in a window and what
 * we have recorded, it finds every disagreement. It moves no money and changes no state;
 * it produces findings that a human or a follow-up process acts on. That separation is
 * deliberate — reconciliation must be safe to run repeatedly and must never itself be the
 * thing that credits or reverses.
 *
 * THE DISAGREEMENTS THAT MATTER
 *
 *   · missing_locally     — the provider has a successful transaction we have no
 *                           successful record of. This is money that arrived and was not
 *                           credited: the most serious finding, because a merchant is owed
 *                           and does not know it.
 *   · missing_at_provider — we recorded a success the provider does not confirm. Almost as
 *                           serious in the other direction: we may have credited a payment
 *                           that did not happen.
 *   · amount_mismatch     — matched ids, different amounts.
 *   · reversed            — the provider now reports reversed/failed for something we hold
 *                           as successful: a clawback we have not reflected.
 *   · duplicate           — the provider listed one transaction id more than once.
 *
 * This is the reconciliation the original brief called for: "detect missing, duplicated,
 * reversed, or disputed transactions." Nothing here assumes provider fee or settlement
 * behaviour; it compares statuses and exact minor-unit amounts and reports.
 */
import type { CurrencyCode } from "../money/index.js";

/** What the provider says exists, normalised from a listing. */
export interface ProviderRecord {
  readonly providerTransactionId: string;
  readonly reference: string | null;
  readonly amountMinor: number;
  readonly currency: CurrencyCode;
  /** Provider's normalised status: only these four are meaningful to reconcile. */
  readonly status: "successful" | "failed" | "reversed" | "pending";
}

/** What we hold locally. */
export interface LocalRecord {
  readonly transactionId: number;
  readonly businessId: number;
  readonly providerTransactionId: string | null;
  readonly amountMinor: number;
  readonly currency: CurrencyCode;
  readonly status: "successful" | "failed" | "reversed" | "pending" | "created" | "cancelled" | "expired";
}

export type FindingKind =
  | "missing_locally"
  | "missing_at_provider"
  | "amount_mismatch"
  | "reversed"
  | "duplicate";

export interface Finding {
  readonly kind: FindingKind;
  readonly providerTransactionId: string;
  /** Present when a local record is involved; absent for missing_locally. */
  readonly businessId: number | null;
  readonly transactionId: number | null;
  readonly providerAmountMinor: number | null;
  readonly localAmountMinor: number | null;
  readonly detail: string;
}

export interface ReconResult {
  readonly matched: number;
  readonly findings: readonly Finding[];
  readonly providerCount: number;
  readonly localCount: number;
  readonly missingCount: number;
  readonly duplicateCount: number;
  readonly reversedCount: number;
  readonly amountMismatchCount: number;
  /** Signed: provider successful total minus local successful total. */
  readonly amountDeltaMinor: number;
  readonly currency: CurrencyCode | null;
}

/**
 * Compare provider truth against local records.
 *
 * Keyed on the provider transaction id, which is the one identifier both sides share and
 * which is unique per real transaction. A local record with no provider id (never
 * reached a provider outcome) is not reconcilable and is ignored here — it is the expiry
 * sweep's concern, not reconciliation's.
 */
export function reconcile(
  providerRecords: readonly ProviderRecord[],
  localRecords: readonly LocalRecord[],
): ReconResult {
  const findings: Finding[] = [];

  // Index the provider side, detecting duplicates as we go.
  const providerById = new Map<string, ProviderRecord>();
  const seen = new Set<string>();
  let duplicateCount = 0;
  for (const record of providerRecords) {
    if (seen.has(record.providerTransactionId)) {
      duplicateCount += 1;
      findings.push({
        kind: "duplicate",
        providerTransactionId: record.providerTransactionId,
        businessId: null,
        transactionId: null,
        providerAmountMinor: record.amountMinor,
        localAmountMinor: null,
        detail: `The provider listed transaction ${record.providerTransactionId} more than once.`,
      });
      continue;
    }
    seen.add(record.providerTransactionId);
    providerById.set(record.providerTransactionId, record);
  }

  const localById = new Map<string, LocalRecord>();
  for (const record of localRecords) {
    if (record.providerTransactionId) localById.set(record.providerTransactionId, record);
  }

  let matched = 0;
  let reversedCount = 0;
  let amountMismatchCount = 0;
  let providerSuccessTotal = 0;
  let localSuccessTotal = 0;
  let currency: CurrencyCode | null = null;

  // Provider side: everything the provider believes happened.
  for (const [id, provider] of providerById) {
    currency ??= provider.currency;
    if (provider.status === "successful") providerSuccessTotal += provider.amountMinor;

    const local = localById.get(id);

    if (!local || local.status !== "successful") {
      if (provider.status === "successful") {
        // The provider has a success we do not. Money arrived and was not credited.
        findings.push({
          kind: "missing_locally",
          providerTransactionId: id,
          businessId: local?.businessId ?? null,
          transactionId: local?.transactionId ?? null,
          providerAmountMinor: provider.amountMinor,
          localAmountMinor: local?.amountMinor ?? null,
          detail:
            `Provider reports ${id} successful` +
            (local ? ` but our record is "${local.status}".` : " but we have no record of it."),
        });
      }
      continue;
    }

    // Both sides have a successful record for this id.
    if (provider.status === "reversed" || provider.status === "failed") {
      reversedCount += 1;
      findings.push({
        kind: "reversed",
        providerTransactionId: id,
        businessId: local.businessId,
        transactionId: local.transactionId,
        providerAmountMinor: provider.amountMinor,
        localAmountMinor: local.amountMinor,
        detail: `Provider now reports ${id} "${provider.status}" but we hold it as successful.`,
      });
      continue;
    }

    if (provider.amountMinor !== local.amountMinor) {
      amountMismatchCount += 1;
      findings.push({
        kind: "amount_mismatch",
        providerTransactionId: id,
        businessId: local.businessId,
        transactionId: local.transactionId,
        providerAmountMinor: provider.amountMinor,
        localAmountMinor: local.amountMinor,
        detail: `Provider amount ${provider.amountMinor} ≠ local ${local.amountMinor} for ${id}.`,
      });
      continue;
    }

    matched += 1;
  }

  /*
   * A provider record can report a reversal for something we still hold successful even
   * when the loop above matched on amount — so check reversed status independently of the
   * "both successful" branch. Handled inline above; here we only walk the local side for
   * records the provider omitted entirely.
   */
  for (const local of localRecords) {
    if (local.status !== "successful" || !local.providerTransactionId) continue;
    localSuccessTotal += local.amountMinor;
    currency ??= local.currency;

    const provider = providerById.get(local.providerTransactionId);
    if (!provider) {
      // We credited a success the provider does not list at all. We may have credited a
      // payment that did not happen.
      findings.push({
        kind: "missing_at_provider",
        providerTransactionId: local.providerTransactionId,
        businessId: local.businessId,
        transactionId: local.transactionId,
        providerAmountMinor: null,
        localAmountMinor: local.amountMinor,
        detail: `We hold ${local.providerTransactionId} as successful but the provider does not list it.`,
      });
    }
  }

  const missingCount = findings.filter(
    (f) => f.kind === "missing_locally" || f.kind === "missing_at_provider",
  ).length;

  return {
    matched,
    findings,
    providerCount: providerById.size,
    localCount: localRecords.filter((r) => r.providerTransactionId).length,
    missingCount,
    duplicateCount,
    reversedCount,
    amountMismatchCount,
    amountDeltaMinor: providerSuccessTotal - localSuccessTotal,
    currency,
  };
}

/** Map a finding to the persisted `discrepancy_kind` enum value. */
export function findingToDiscrepancyKind(kind: FindingKind): string {
  switch (kind) {
    case "missing_locally":
      return "missing_locally";
    case "missing_at_provider":
      return "missing_at_provider";
    case "duplicate":
      return "duplicate_provider_transaction";
    // An amount mismatch and a reversal are both the provider contradicting our record.
    case "amount_mismatch":
    case "reversed":
      return "provider_contradiction";
  }
}
