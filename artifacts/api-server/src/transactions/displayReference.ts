/*
 * The reference a customer (and support) sees for a ledger row, when there is no provider reference.
 *
 * It used to be `REF-PP-<row id>` on case screens and `TXN-<date>-<last 4 digits of the row id>` on
 * receipts and emails. Both are sequential: anyone holding one can write down the next. A fraudster
 * can quote "REF-PP-73" to support as "their" payment, or forge a convincing receipt.
 *
 * This one is derived from `wallet_transaction_reference`, a random UUID every ledger row already
 * has (gen_random_uuid()): its first 60 bits, written as "PP" + 12 characters of Crockford base32 —
 * the same shape as the bank-transfer public reference (`transfers/publicReference.ts`). So:
 *
 *   - it cannot be guessed or enumerated (60 random bits; and every lookup is scoped to the owner);
 *   - it needs no new column, no backfill and no migration on the ledger table;
 *   - it decodes back to the UUID prefix, so a lookup is a prefix match on a column we already have.
 *
 * Old receipts carrying REF-PP / TXN references are still accepted by the owner-scoped lookups.
 */

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PREFIX = "PP";
const CHARS = 12; // 12 × 5 bits = 60 bits = 15 hex digits
const HEX_DIGITS = 15;

const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

/** "3f2b9c1e-…" → "PP7WNSR3R…" (14 characters). Null when the input is not a UUID. */
export function displayReferenceFromUuid(uuid: string | null | undefined): string | null {
  if (!isUuid(uuid)) return null;
  const hex = uuid.replace(/-/g, "").slice(0, HEX_DIGITS).toLowerCase();
  let n = BigInt(`0x${hex}`);
  let out = "";
  for (let i = 0; i < CHARS; i += 1) {
    out = ALPHABET[Number(n & 31n)] + out;
    n >>= 5n;
  }
  return `${PREFIX}${out}`;
}

/**
 * The inverse: the 15-hex-digit UUID prefix a display reference stands for, or null. Accepts the
 * spaced/grouped forms a customer reads out ("PP 7WNS R3R…"), and the usual Crockford confusions
 * (O→0, I/L→1).
 */
export function uuidPrefixFromDisplayReference(reference: string | null | undefined): string | null {
  const raw = String(reference ?? "")
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (!raw.startsWith(PREFIX) || raw.length !== PREFIX.length + CHARS) return null;
  let n = 0n;
  for (const ch of raw.slice(PREFIX.length)) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) return null;
    n = (n << 5n) | BigInt(v);
  }
  return n.toString(16).padStart(HEX_DIGITS, "0");
}

/**
 * References that only restate a row id (REFUND-12, PP-XFER-40). They are internal bookkeeping, not
 * something to show a customer, because they are as guessable as the id itself.
 */
export function isSequentialReference(value: string | null | undefined): boolean {
  const v = String(value ?? "").trim().toUpperCase();
  return /^(REFUND|PP-XFER|REF-PP|TXN)-\d{1,12}$/.test(v) || /^TXN-\d{8}-\d{4}$/.test(v);
}
