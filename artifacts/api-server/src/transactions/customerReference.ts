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

export function customerReference(opts: {
  reference?: string | null;
  transactionId?: number | string | null;
  at?: Date;
}): string {
  const real = String(opts.reference ?? "").trim();
  if (real) return real;
  return formatTransactionReference(opts);
}

export function referenceDate(at: Date | string | null | undefined): Date | undefined {
  if (!at) return undefined;
  const d = at instanceof Date ? at : new Date(at);
  return Number.isNaN(d.getTime()) ? undefined : d;
}
