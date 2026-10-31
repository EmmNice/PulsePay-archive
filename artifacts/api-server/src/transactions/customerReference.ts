import { displayReferenceFromUuid, isSequentialReference } from "./displayReference";

/**
 * Legacy receipt reference: `TXN-<date>-<last 4 digits of the row id>`. Sequential, so it is only
 * used now when a row has neither a provider reference nor a wallet UUID (never, for real rows).
 */
export function formatTransactionReference(opts: {
  transactionId?: number | string | null;
  at?: Date;
}): string {
  const at = opts.at ?? new Date();
  const day = `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, "0")}${String(
    at.getDate(),
  ).padStart(2, "0")}`;

  const digits = String(opts.transactionId ?? "").replace(/\D/g, "");
  const tail = digits ? digits.slice(-4).padStart(4, "0") : "0000";
  return `TXN-${day}-${tail}`;
}

/**
 * The reference shown to the customer for a transaction:
 *   1. the provider's own reference, when there is one and it is not just our row id restated;
 *   2. otherwise the non-guessable reference derived from the row's wallet UUID (displayReference.ts);
 *   3. the legacy TXN form only when neither exists.
 */
export function customerReference(opts: {
  reference?: string | null;
  transactionId?: number | string | null;
  walletReference?: string | null;
  at?: Date;
}): string {
  const real = String(opts.reference ?? "").trim();
  // A wallet UUID passed as the reference (transfer emails) is random, so it is kept: the email
  // template shortens it for the receipt number and prints it in full in the details.
  if (real && !isSequentialReference(real)) return real;
  const derived = displayReferenceFromUuid(opts.walletReference);
  if (derived) return derived;
  if (real) return real;
  return formatTransactionReference(opts);
}

export function referenceDate(at: Date | string | null | undefined): Date | undefined {
  if (!at) return undefined;
  const d = at instanceof Date ? at : new Date(at);
  return Number.isNaN(d.getTime()) ? undefined : d;
}
