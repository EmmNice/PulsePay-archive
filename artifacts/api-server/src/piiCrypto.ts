import crypto from "crypto";
import { isProduction } from "./env";

let _encKeyWarned = false;

export function assertKycEncryptionConfigured(): void {
  const hex = process.env.KYC_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("KYC_ENCRYPTION_KEY must be a valid 64-character hexadecimal key");
  }
}

function getEncKey(): Buffer {
  const hex = process.env.KYC_ENCRYPTION_KEY;
  if (hex && hex.length === 64) return Buffer.from(hex, "hex");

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
