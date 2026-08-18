/**
 * Encryption at rest, and one-way hashing for credentials.
 *
 * TWO DIFFERENT JOBS, DELIBERATELY NOT CONFLATED
 *
 *   Encryption (reversible) is for values we must be able to read back: a TOTP
 *   secret has to be recovered to verify a code, and a webhook signing secret has
 *   to be recovered to sign a payload.
 *
 *   Hashing (one-way) is for values we only ever need to *compare*: session
 *   tokens, password-reset tokens, recovery codes, API keys. Storing these
 *   encrypted rather than hashed would be a mistake — it would mean a database
 *   leak plus the key yields working credentials, when nothing about the design
 *   requires them to be readable at all.
 *
 * WHY AES-256-GCM
 *
 *   Authenticated encryption. A tampered ciphertext fails to decrypt rather than
 *   producing garbage that some caller then treats as a secret. Plain CBC or CTR
 *   would encrypt just as well and detect nothing.
 *
 * WHY CIPHERTEXTS ARE BOUND TO A CONTEXT
 *
 *   Every ciphertext is authenticated against a context label such as
 *   `mfa_secret` or `director_bvn`. Without it, ciphertexts are interchangeable:
 *   anyone able to write to the database could move a value from one column to
 *   another — say a known TOTP secret into a BVN field, or one user's MFA secret
 *   onto another user's row — and it would decrypt perfectly. The label makes
 *   that a decryption failure.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export class CryptoError extends Error {
  override readonly name: string = "CryptoError";
}

export class KeyConfigurationError extends CryptoError {
  override readonly name = "KeyConfigurationError";
}

export class DecryptionError extends CryptoError {
  override readonly name = "DecryptionError";
}

/**
 * What a ciphertext is for.
 *
 * A closed set rather than free-form strings, so a typo is a compile error and
 * the full list of encrypted-at-rest fields is greppable in one place.
 */
export type SecretContext =
  | "mfa_secret"
  | "mfa_recovery_seed"
  | "director_bvn"
  | "director_nin"
  | "webhook_signing_secret"
  | "provider_credential";

/** Envelope version, so the scheme can change without orphaning stored data. */
const VERSION = 1;
const IV_BYTES = 12; // 96 bits, the size GCM is specified for
const TAG_BYTES = 16;
const KEY_BYTES = 32; // AES-256

/**
 * Parse a configured key.
 *
 * Accepts hex or base64 and requires exactly 32 bytes. A short key is rejected
 * rather than padded or stretched: silently accepting a weak key is worse than
 * refusing to start, because the failure is invisible.
 */
export function parseEncryptionKey(raw: string, variableName = "COLLECT_ENCRYPTION_KEY"): Buffer {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new KeyConfigurationError(`${variableName} is empty.`);
  }

  let key: Buffer | null = null;
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length === KEY_BYTES * 2) {
    key = Buffer.from(trimmed, "hex");
  } else {
    const decoded = Buffer.from(trimmed, "base64");
    // Buffer.from(..., "base64") never throws; it silently discards anything it
    // cannot parse. So the length check is the only real validation.
    if (decoded.length === KEY_BYTES) key = decoded;
  }

  if (!key || key.length !== KEY_BYTES) {
    throw new KeyConfigurationError(
      `${variableName} must be exactly ${KEY_BYTES} bytes, given as ${KEY_BYTES * 2} hex ` +
        `characters or ${Math.ceil((KEY_BYTES * 4) / 3)} base64 characters. ` +
        `Generate one with: openssl rand -base64 ${KEY_BYTES}`,
    );
  }

  // An all-zero key is almost certainly a placeholder that made it to a
  // deployment. It encrypts perfectly well, which is exactly the problem.
  if (key.every((byte) => byte === 0)) {
    throw new KeyConfigurationError(`${variableName} is all zero bytes, which is not a real key.`);
  }

  return key;
}

/** Encrypt a value, binding it to its context. Returns the storable envelope. */
export function encryptSecret(plaintext: string, context: SecretContext, key: Buffer): Buffer {
  if (key.length !== KEY_BYTES) {
    throw new KeyConfigurationError(`Encryption key must be ${KEY_BYTES} bytes.`);
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  // The context is authenticated but not encrypted: it is not a secret, it just
  // has to be impossible to change without invalidating the ciphertext.
  cipher.setAAD(Buffer.from(context, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([VERSION]), iv, tag, ciphertext]);
}

/**
 * Decrypt a value.
 *
 * Throws if the key is wrong, the ciphertext or tag has been altered, or the
 * context does not match what it was encrypted under.
 */
export function decryptSecret(envelope: Buffer, context: SecretContext, key: Buffer): string {
  if (key.length !== KEY_BYTES) {
    throw new KeyConfigurationError(`Encryption key must be ${KEY_BYTES} bytes.`);
  }
  if (envelope.length < 1 + IV_BYTES + TAG_BYTES) {
    throw new DecryptionError("Ciphertext envelope is too short to be valid.");
  }

  const version = envelope[0];
  if (version !== VERSION) {
    throw new DecryptionError(
      `Unsupported ciphertext version ${version}. This value was written by a different ` +
        `encryption scheme and needs migrating, not reinterpreting.`,
    );
  }

  const iv = envelope.subarray(1, 1 + IV_BYTES);
  const tag = envelope.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
  const ciphertext = envelope.subarray(1 + IV_BYTES + TAG_BYTES);

  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    // The underlying error is deliberately not surfaced, and neither is the
    // context. Distinguishing "wrong key" from "tampered ciphertext" from "wrong
    // context" gives an attacker a free oracle, and none of the three is
    // separately actionable for us. The message is byte-identical in all three
    // cases — including the context in it would have made them distinguishable,
    // which a test now prevents. The caller already knows which context it
    // passed, so nothing is lost for debugging.
    throw new DecryptionError(
      "Could not decrypt: the key is wrong, the value has been altered, or it was " +
        "encrypted under a different context.",
    );
  }
}

// ---------------------------------------------------------------------------
// One-way hashing
// ---------------------------------------------------------------------------

/**
 * Hash a high-entropy token for storage: session tokens, reset tokens, recovery
 * codes, API keys.
 *
 * Plain SHA-256 rather than bcrypt or argon2, and that is correct here — but only
 * because these values are 128+ bits of output from a CSPRNG. A slow hash exists
 * to make brute force expensive, which matters for low-entropy human passwords
 * and is pointless against a random 24-character token. Using bcrypt here would
 * add latency to every authenticated request and buy nothing.
 *
 * Passwords are the opposite case and use bcrypt; see `auth/password.ts`.
 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Hash an API key secret with a server-side pepper.
 *
 * The pepper lives in configuration, not the database, so a leaked database dump
 * alone does not permit offline verification of guessed keys.
 */
export function hashApiKeySecret(secret: string, pepper: string): string {
  if (pepper.trim().length < 16) {
    throw new KeyConfigurationError(
      "COLLECT_API_KEY_PEPPER must be at least 16 characters. Its purpose is to make a " +
        "leaked database insufficient for verifying guessed keys, which a short value does not do.",
    );
  }
  return createHash("sha256").update(`${pepper}:${secret}`, "utf8").digest("hex");
}

/**
 * Constant-time comparison of two hex digests.
 *
 * `===` on a hash leaks, through timing, how many leading characters matched.
 * That is a narrow channel but a real one, and the fix costs nothing.
 */
export function secretsMatch(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  // timingSafeEqual throws on a length mismatch, which would itself leak. Hash
  // both sides to a fixed width first so every comparison costs the same.
  const leftDigest = createHash("sha256").update(left).digest();
  const rightDigest = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

/** A cryptographically random token, base64url, for sessions and reset links. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
