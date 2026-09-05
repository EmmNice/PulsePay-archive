/**
 * AES-256-GCM encryption for personally identifying data at rest.
 *
 * Storage format: "<12-byte-iv-hex>:<16-byte-authtag-hex>:<ciphertext-hex>".
 * GCM is authenticated, so tampering is detected rather than silently decrypted.
 *
 * Required env var: KYC_ENCRYPTION_KEY — 64-char hex (32 bytes). Generate with
 *   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
 *
 * WHY THIS IS ITS OWN MODULE
 * ─────────────────────────────────────────────────────────────────────────────
 * These four functions were part of `kyc.ts`, which also holds the KYC limit
 * middleware and the multer upload instance — so it imports `./db`, `./limits` and
 * `./securityTelemetry`, and constructing the connection pool at import time means
 * anything that wants to decrypt a value inherits a hard dependency on
 * DATABASE_URL being set.
 *
 * That was fine while only route handlers decrypted things. It stopped being fine
 * when `safeUser.ts` — the response sanitiser, deliberately an import-free pure
 * module so that its guard test can read it without a database — needed to decrypt
 * a date of birth on the way out.
 *
 * So the primitives live here with no dependencies beyond `node:crypto` and the
 * `isProduction` flag. `kyc.ts` re-exports them, so every existing importer and
 * every test that mocks `../kyc` keeps working unchanged.
 */
import crypto from "crypto";
import { isProduction } from "./env";

let _encKeyWarned = false;

/**
 * Durable identity sessions must never use the development fallback key.
 * Call this before persisting recoverable BVN/DOB/phone data.
 */
export function assertKycEncryptionConfigured(): void {
  const hex = process.env.KYC_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("KYC_ENCRYPTION_KEY must be a valid 64-character hexadecimal key");
  }
}

function getEncKey(): Buffer {
  const hex = process.env.KYC_ENCRYPTION_KEY;
  if (hex && hex.length === 64) return Buffer.from(hex, "hex");

  /*
   * In production there is no fallback.
   *
   * This used to derive a key from the literal string
   * "pulsepay_dev_kyc_key_not_for_prod" and carry on with a console.error. The
   * consequence was worse than storing plaintext: every BVN and NIN was
   * AES-256-GCM encrypted with a key printed in the source, so the ciphertext
   * looked protected in the database, passed any "is PII encrypted?" review, and
   * was decryptable by anyone who could read this repository.
   *
   * A missing key is now a hard failure on the encrypt/decrypt path. That means a
   * misconfigured production deploy cannot verify KYC at all — which is the
   * correct outcome, because the alternative is silently accumulating identity
   * numbers nobody can protect.
   */
  if (isProduction) {
    throw new Error(
      "KYC_ENCRYPTION_KEY is not set or is not 64 hex characters. Refusing to " +
        "encrypt or decrypt identity data with a fallback key in production.",
    );
  }
  if (!_encKeyWarned) {
    console.error(
      "[KYC] WARNING: KYC_ENCRYPTION_KEY not set or invalid. Using a deterministic " +
        "DEVELOPMENT key — identity data written now is NOT protected and cannot be " +
        "migrated to a real key later. This throws in production.",
    );
    _encKeyWarned = true;
  }
  const fallback = Buffer.alloc(32);
  Buffer.from("pulsepay_dev_kyc_key_not_for_prod").copy(fallback);
  return fallback;
}

export function encryptPii(plaintext: string): string {
  const key = getEncKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptPii(ciphertext: string): string {
  const key = getEncKey();
  const parts = ciphertext.split(":");
  if (parts.length !== 3) throw new Error("Invalid PII ciphertext format");
  const [ivHex, authTagHex, encHex] = parts;
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(authTagHex, "hex"));
  return decipher.update(Buffer.from(encHex, "hex"), undefined, "utf8") + decipher.final("utf8");
}

/**
 * Does this look like `encryptPii` output — `iv:authTag:ciphertext`, all hex?
 *
 * Used to tell a legacy plaintext value from ciphertext so a migration and a
 * read-time fallback can both run against a half-migrated column. Checked
 * structurally rather than by attempting a decrypt, because a decrypt failure is a
 * signal worth preserving: it means "the key is wrong", not "this was plaintext".
 *
 * Nothing this is applied to can be mistaken for the format — a date of birth
 * (`YYYY-MM-DD`) has no colons, and a BVN is 11 digits.
 */
export function looksLikePiiCiphertext(value: string): boolean {
  const parts = value.split(":");
  if (parts.length !== 3) return false;
  const [iv, tag, body] = parts;
  return (
    /^[0-9a-fA-F]{24}$/.test(iv) &&
    /^[0-9a-fA-F]{32}$/.test(tag) &&
    /^[0-9a-fA-F]+$/.test(body) &&
    body.length > 0
  );
}
