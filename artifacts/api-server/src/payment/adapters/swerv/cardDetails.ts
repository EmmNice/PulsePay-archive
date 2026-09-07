/**
 * Decryption of Swerv's `encrypted_details` card payload.
 *
 * ## The scheme, as Swerv documents it
 *
 * From https://docs.swervpay.co/card/introduction:
 *
 *   Algorithm:  AES (RijndaelManaged)
 *   Mode:       CBC
 *   Padding:    PKCS7
 *   Block Size: 128-bit
 *   Key:        the FIRST 16 characters of your Business ID
 *   IV:         the LAST 16 characters of your Business ID
 *
 * A 16-character key is a 128-bit key, so this is `aes-128-cbc` in Node terms.
 * Node's default padding for CBC is PKCS#7, which is the same scheme .NET calls
 * PKCS7, so `setAutoPadding` is left at its default.
 *
 * Note that key and IV are derived from the same string and, for a Business ID
 * shorter than 32 characters, overlap. That is Swerv's design, not a
 * transcription error — a 26-character id yields a key and IV sharing six bytes.
 * It is reproduced exactly because the goal is to decrypt what Swerv sends.
 *
 * ## Handling rules for what comes out
 *
 * The plaintext is a PAN and a CVV. Everything in this module is written so that
 * those values have exactly one way out — the return value — and no way into a
 * log, an error message, or a thrown stack:
 *
 *   - No decrypted value is ever interpolated into an Error message.
 *   - `describeDecryptFailure` deliberately reports only *shape* information.
 *   - `redactCardDetails` exists so callers that must log something can.
 *
 * PulsePay's own storage rules still apply on top of this: the PAN is encrypted
 * at rest with `KYC_ENCRYPTION_KEY` and the CVV is never persisted at all (see
 * the `virtual_cards` schema comments and `migrate_card_pci.ts`). This module
 * only gets the values out of Swerv's envelope; it does not decide where they go.
 */

import { createDecipheriv } from "node:crypto";

/** Fields we are willing to read out of the decrypted envelope. */
export interface SwervCardSecrets {
  /** Full PAN, digits only (separators stripped). */
  pan?: string;
  cvv?: string;
  /** Two-digit month, if the payload carried one. */
  expiryMonth?: string;
  /** Four-digit year, if the payload carried one. */
  expiryYear?: string;
  /** Cardholder name, if present — not sensitive, but carried for completeness. */
  nameOnCard?: string;
}

/**
 * Raised when the envelope cannot be opened.
 *
 * Carries no plaintext and no ciphertext — only a reason and the observable
 * shape, so it is safe to log in full.
 */
export class SwervCardDetailsError extends Error {
  readonly reason:
    | "no_business_id"
    | "business_id_too_short"
    | "empty_ciphertext"
    | "undecodable_ciphertext"
    | "decrypt_failed"
    | "not_json"
    | "no_recognised_fields";

  constructor(reason: SwervCardDetailsError["reason"], detail: string) {
    super(`[Swerv] could not read encrypted card details: ${detail}`);
    this.name = "SwervCardDetailsError";
    this.reason = reason;
  }
}

/**
 * Derive the AES key and IV from the Business ID.
 *
 * ── THE ORIENTATION, MEASURED AGAINST A REAL CARD ────────────────────────────
 *
 * key = the LAST 16 characters. iv = the FIRST 16.
 *
 * This was the other way round, and it never worked. Decrypting a genuine envelope from an ACTIVE
 * sandbox card with key-first/iv-last fails outright:
 *
 *     error:1C800064:Provider routines::bad decrypt
 *
 * Swapped, the same ciphertext opens cleanly:
 *
 *     {"card_number":"55555525163…","cvv":"089","expiry":"03/27","masked_pan":"555555******4714"}
 *
 * The mistake was invisible for as long as it existed because no card had ever reached ACTIVE in the
 * sandbox — every issuance failed for unrelated reasons, so there was no envelope to open and the
 * orientation was never exercised. The cost of it shipping would have been a customer paying a
 * non-refundable issuance fee and then being unable to see their own card number, with the failure
 * looking like a provider problem.
 *
 * A Swerv business id is 24 characters (`bsn_` plus 20), so these two windows OVERLAP by eight
 * characters. That looks wrong and is correct — it is their scheme, and it is why an id shorter than
 * 32 characters is normal rather than a misconfiguration.
 *
 * Fails closed when the id is too short to supply 16 bytes. Padding a short id would produce a key
 * that decrypts nothing while looking like it worked.
 */
function deriveKeyAndIv(businessId: string): { key: Buffer; iv: Buffer } {
  if (!businessId) {
    throw new SwervCardDetailsError("no_business_id", "SWERV_BUSINESS_ID is not set");
  }
  if (businessId.length < 16) {
    throw new SwervCardDetailsError(
      "business_id_too_short",
      `SWERV_BUSINESS_ID is ${businessId.length} characters; the scheme needs at least 16`,
    );
  }
  // LAST 16 is the key, FIRST 16 is the IV. Proven against a real envelope — see the note above.
  const key = Buffer.from(businessId.slice(-16), "utf8");
  const iv = Buffer.from(businessId.slice(0, 16), "utf8");
  // A multi-byte character inside either window would make these longer than 16
  // bytes and aes-128-cbc would reject them. Checking here gives a clear reason
  // rather than an opaque OpenSSL error.
  if (key.length !== 16 || iv.length !== 16) {
    throw new SwervCardDetailsError(
      "business_id_too_short",
      `SWERV_BUSINESS_ID does not yield 16-byte key/IV windows ` +
        `(got ${key.length}/${iv.length} bytes) — it must be plain ASCII`,
    );
  }
  return { key, iv };
}

/**
 * Decode the ciphertext string into bytes.
 *
 * Swerv does not document the transport encoding of `encrypted_details`. Base64
 * is tried first because it is what the field looks like in practice, then hex.
 * A strict round-trip check is used rather than `Buffer.from(s, "base64")` alone,
 * because that call silently ignores invalid characters and would hand OpenSSL
 * truncated garbage.
 */
function decodeCiphertext(raw: string): Buffer {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new SwervCardDetailsError("empty_ciphertext", "encrypted_details was empty");
  }

  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
    return Buffer.from(trimmed, "hex");
  }

  const base64 = Buffer.from(trimmed, "base64");
  if (base64.length > 0 && base64.toString("base64").replace(/=+$/, "") === trimmed.replace(/=+$/, "")) {
    return base64;
  }

  // Base64url is a plausible variant; normalise and retry once.
  const normalised = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const urlDecoded = Buffer.from(normalised, "base64");
  if (urlDecoded.length > 0) return urlDecoded;

  throw new SwervCardDetailsError(
    "undecodable_ciphertext",
    `encrypted_details is neither hex nor base64 (length ${trimmed.length})`,
  );
}

/** Pull a string field, tolerating the several spellings a provider might use. */
function pick(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

/**
 * Split an expiry field into month and year.
 *
 * Handles `MM/YY`, `MM/YYYY`, `YYYY-MM-DD` and `MMYY`, and returns nothing at all
 * when the shape is unrecognised. Guessing here would print a wrong expiry on a
 * real card face, which makes the card look broken to the customer and to the
 * merchant.
 */
export function splitExpiry(
  raw: string | undefined,
): { expiryMonth: string; expiryYear: string } | undefined {
  if (!raw) return undefined;
  const s = raw.trim();

  // YYYY-MM-DD or YYYY-MM
  let m = /^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/.exec(s);
  if (m) return { expiryMonth: m[2].padStart(2, "0"), expiryYear: m[1] };

  // MM/YY or MM/YYYY (also tolerates '-' and ' ' separators)
  m = /^(\d{1,2})\s*[/\-\s]\s*(\d{2}|\d{4})$/.exec(s);
  if (m) {
    const month = m[1].padStart(2, "0");
    const year = m[2].length === 2 ? `20${m[2]}` : m[2];
    return { expiryMonth: month, expiryYear: year };
  }

  // MMYY with no separator
  m = /^(\d{2})(\d{2})$/.exec(s);
  if (m) return { expiryMonth: m[1], expiryYear: `20${m[2]}` };

  return undefined;
}

/**
 * Decrypt `encrypted_details` and extract the card secrets.
 *
 * @param encryptedDetails the `encrypted_details` field from a Swerv card object
 * @param businessId       SWERV_BUSINESS_ID — supplies both key and IV
 */
export function decryptCardDetails(
  encryptedDetails: string,
  businessId: string,
): SwervCardSecrets {
  const { key, iv } = deriveKeyAndIv(businessId);
  const ciphertext = decodeCiphertext(encryptedDetails);

  let plaintext: string;
  try {
    const decipher = createDecipheriv("aes-128-cbc", key, iv);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch (err) {
    // The OpenSSL message ("bad decrypt") carries no secret, but the input might
    // appear in a verbose stack, so nothing from `err` is forwarded.
    throw new SwervCardDetailsError(
      "decrypt_failed",
      `AES-128-CBC decryption failed over ${ciphertext.length} bytes — ` +
        `check that SWERV_BUSINESS_ID matches the business that issued the card`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new SwervCardDetailsError(
      "not_json",
      `decrypted payload was not JSON (${plaintext.length} characters)`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SwervCardDetailsError("not_json", "decrypted payload was not a JSON object");
  }

  const obj = parsed as Record<string, unknown>;

  const panRaw = pick(obj, "card_number", "cardNumber", "pan", "number");
  const cvv = pick(obj, "cvv", "cvv2", "card_cvv", "cardCvv", "security_code");
  const nameOnCard = pick(obj, "name_on_card", "nameOnCard", "card_holder", "cardHolder");

  // Explicit month/year fields win over a combined expiry string.
  let expiryMonth = pick(obj, "expiry_month", "expiryMonth", "exp_month");
  let expiryYear = pick(obj, "expiry_year", "expiryYear", "exp_year");
  if (!expiryMonth || !expiryYear) {
    const combined = splitExpiry(pick(obj, "expiry", "expiry_date", "expiryDate", "exp"));
    if (combined) {
      expiryMonth ??= combined.expiryMonth;
      expiryYear ??= combined.expiryYear;
    }
  }
  if (expiryMonth) expiryMonth = expiryMonth.padStart(2, "0");
  if (expiryYear && expiryYear.length === 2) expiryYear = `20${expiryYear}`;

  const pan = panRaw ? panRaw.replace(/\D/g, "") : undefined;

  if (!pan && !cvv && !expiryMonth && !expiryYear) {
    // Report the key names, never the values — key names are not sensitive and
    // are exactly what is needed to fix a mapping mismatch.
    throw new SwervCardDetailsError(
      "no_recognised_fields",
      `decrypted payload had no recognised card fields (keys: ${Object.keys(obj).join(", ")})`,
    );
  }

  return { pan, cvv, expiryMonth, expiryYear, nameOnCard };
}

/** Mask a PAN to its last four digits, in PulsePay's display format. */
export function maskPan(pan: string | undefined): string | undefined {
  if (!pan) return undefined;
  const digits = pan.replace(/\D/g, "");
  if (digits.length < 4) return undefined;
  return `•••• •••• •••• ${digits.slice(-4)}`;
}

/**
 * A log-safe summary of a secrets object.
 *
 * Use this anywhere a decrypted payload would otherwise be tempting to log. It
 * reports presence and last-four only — never the PAN, never the CVV.
 */
export function redactCardDetails(secrets: SwervCardSecrets): Record<string, unknown> {
  return {
    hasPan: !!secrets.pan,
    last4: secrets.pan ? secrets.pan.slice(-4) : undefined,
    hasCvv: !!secrets.cvv,
    hasExpiry: !!(secrets.expiryMonth && secrets.expiryYear),
  };
}

/**
 * Describe a decryption failure for logs without revealing the ciphertext.
 * Any non-`SwervCardDetailsError` is reduced to its class name for the same
 * reason.
 */
export function describeDecryptFailure(err: unknown): string {
  if (err instanceof SwervCardDetailsError) return `${err.reason}: ${err.message}`;
  if (err instanceof Error) return `unexpected ${err.name}`;
  return "unexpected non-error throw";
}
