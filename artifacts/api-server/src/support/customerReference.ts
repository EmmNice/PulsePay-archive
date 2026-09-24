const CUSTOMER_REF_PREFIX = "REF-PP-";

export function formatCustomerTransactionReference(
  transactionId: number | null | undefined,
): string | null {
  if (typeof transactionId !== "number" || !Number.isFinite(transactionId) || transactionId <= 0) {
    return null;
  }
  return `${CUSTOMER_REF_PREFIX}${transactionId}`;
}

export function parseCustomerTransactionReference(
  reference: string | null | undefined,
): number | null {
  const raw = String(reference ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
  if (raw === "") return null;
  const m = /^REF-PP-(\d{1,12})$/.exec(raw);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isFinite(id) && id > 0 ? id : null;
}
