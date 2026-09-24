import { createDecipheriv } from "node:crypto";

export interface SwervCardSecrets {
  pan?: string;
  cvv?: string;
  expiryMonth?: string;
  expiryYear?: string;
  nameOnCard?: string;
}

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
  const key = Buffer.from(businessId.slice(-16), "utf8");
  const iv = Buffer.from(businessId.slice(0, 16), "utf8");
  if (key.length !== 16 || iv.length !== 16) {
    throw new SwervCardDetailsError(
      "business_id_too_short",
      `SWERV_BUSINESS_ID does not yield 16-byte key/IV windows ` +
        `(got ${key.length}/${iv.length} bytes) — it must be plain ASCII`,
    );
  }
  return { key, iv };
}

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

  const normalised = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const urlDecoded = Buffer.from(normalised, "base64");
  if (urlDecoded.length > 0) return urlDecoded;

  throw new SwervCardDetailsError(
    "undecodable_ciphertext",
    `encrypted_details is neither hex nor base64 (length ${trimmed.length})`,
  );
}

function pick(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

export function splitExpiry(
  raw: string | undefined,
): { expiryMonth: string; expiryYear: string } | undefined {
  if (!raw) return undefined;
  const s = raw.trim();

  let m = /^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/.exec(s);
  if (m) return { expiryMonth: m[2].padStart(2, "0"), expiryYear: m[1] };

  m = /^(\d{1,2})\s*[/\-\s]\s*(\d{2}|\d{4})$/.exec(s);
  if (m) {
    const month = m[1].padStart(2, "0");
    const year = m[2].length === 2 ? `20${m[2]}` : m[2];
    return { expiryMonth: month, expiryYear: year };
  }

  m = /^(\d{2})(\d{2})$/.exec(s);
  if (m) return { expiryMonth: m[1], expiryYear: `20${m[2]}` };

  return undefined;
}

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
    throw new SwervCardDetailsError(
      "no_recognised_fields",
      `decrypted payload had no recognised card fields (keys: ${Object.keys(obj).join(", ")})`,
    );
  }

  return { pan, cvv, expiryMonth, expiryYear, nameOnCard };
}

export function maskPan(pan: string | undefined): string | undefined {
  if (!pan) return undefined;
  const digits = pan.replace(/\D/g, "");
  if (digits.length < 4) return undefined;
  return `•••• •••• •••• ${digits.slice(-4)}`;
}

export function redactCardDetails(secrets: SwervCardSecrets): Record<string, unknown> {
  return {
    hasPan: !!secrets.pan,
    last4: secrets.pan ? secrets.pan.slice(-4) : undefined,
    hasCvv: !!secrets.cvv,
    hasExpiry: !!(secrets.expiryMonth && secrets.expiryYear),
  };
}

export function describeDecryptFailure(err: unknown): string {
  if (err instanceof SwervCardDetailsError) return `${err.reason}: ${err.message}`;
  if (err instanceof Error) return `unexpected ${err.name}`;
  return "unexpected non-error throw";
}
