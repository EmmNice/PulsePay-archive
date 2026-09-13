/**
 * Accepted identity documents for a Tier 2 upgrade — SINGLE SOURCE OF TRUTH.
 *
 * ## Why this exists
 *
 * 9PSB WaaS v3.1 §6a accepts four ID types, as numeric codes carried in a String:
 *
 *   1 – National ID (NIN)   ← "NIN is Recommended"
 *   2 – Driver's Licence
 *   3 – Voter's Card
 *   4 – International Passport
 *
 * CONFIRMED BY 9PSB in writing, in answer to "what is the exact idType value for
 * NIN": the field is Mandatory, typed String, "should be 1, 2, 3 or 4", with that
 * mapping, and NIN recommended. So `"1"` — a string, not a number — is right, and
 * this is no longer an inference from the PDF.
 *
 * `PsbAdapter` already validated `idType` against exactly this set. The
 * customer-facing route did not: `POST /api/kyc/nin` required
 * `/^\d{11}$/.test(nin)` and rejected everything else before the adapter was ever
 * reached. So a customer holding a driver's licence, voter's card or passport —
 * but no NIN — could not complete Tier 2 at all, and therefore could not get a
 * virtual card, despite the provider being perfectly willing to verify them.
 *
 * ## The NIN is NOT optional — measured 2026-09-13, correcting what this file used to say
 *
 * This docblock previously concluded, from 9PSB's reference payload sending `"nin": ""`, that the
 * NIN is optional and the document is fully described by `idType` + `idNumber`. That is wrong, and
 * it made the other three ID types unusable rather than merely undocumented.
 *
 * Probed against 9PSB's sandbox with a complete §6a bundle:
 *
 *     idType 2 (Driver's Licence), nin ""   → FAILED responseCode 96 "nin is required"
 *     idType 2 (Driver's Licence), nin set  → SUCCESS "Wallet Upgrade request Submitted!"
 *
 * So `idType` + `idNumber` describe WHICH DOCUMENT WAS PHOTOGRAPHED, and the NIN is required
 * alongside it in every case. A customer choosing a driver's licence, voter's card or passport must
 * still supply their NIN, and a customer who has no NIN cannot complete Tier 2 at all — which the
 * UI must say plainly rather than offering an alternative that the provider will refuse.
 *
 * See docs/9psb-tier2-measured-2026-09-13.md for the full trace.
 *
 * ## Deliberately permissive formats
 *
 * Only the NIN has a format we can state with confidence (11 digits, NIMC).
 * Driver's licence, voter's card and passport numbers vary by issuing state, year
 * and series, and 9PSB does not publish a pattern for them. Inventing a regex
 * would reject valid documents, which is a worse failure than passing a malformed
 * one to the provider and surfacing its answer. So non-NIN types get a length and
 * character-class sanity check only, and the provider remains the authority.
 */

export type KycIdTypeCode = "1" | "2" | "3" | "4";

/**
 * Why every Tier 2 submission carries a NIN, whichever document is photographed.
 *
 * Exported as a string because three surfaces need to say the same thing to a customer — the API
 * refusal, the web wizard and the mobile screen — and three hand-written versions of a provider
 * requirement drift apart.
 */
export const NIN_ALWAYS_REQUIRED_MESSAGE =
  "Your NIN is required for Tier 2, whichever ID document you upload. Enter your 11-digit NIN and, " +
  "if you are uploading a different document, tell us which one it is as well.";

export interface KycIdType {
  code: KycIdTypeCode;
  /** Label shown to the customer. */
  label: string;
  /** Whether 9PSB requires an expiry date for this document (§6a). */
  requiresExpiry: boolean;
  /** Human-readable format hint for the UI. */
  hint: string;
}

/**
 * `requiresExpiry` mirrors §6a: idExpiryDate is "Mandatory, Optional for NIN".
 * A NIN does not expire, so demanding one would make Tier 2 impossible; omitting
 * it for the other three guarantees a provider rejection.
 */
export const KYC_ID_TYPES: Readonly<Record<KycIdTypeCode, KycIdType>> = {
  "1": { code: "1", label: "National ID (NIN)",        requiresExpiry: false, hint: "11 digits" },
  "2": { code: "2", label: "Driver's Licence",         requiresExpiry: true,  hint: "As printed on the licence" },
  "3": { code: "3", label: "Voter's Card",             requiresExpiry: true,  hint: "VIN as printed on the card" },
  "4": { code: "4", label: "International Passport",   requiresExpiry: true,  hint: "Passport number" },
} as const;

/** The code 9PSB recommends, and the one the KYC flow collects by default. */
export const DEFAULT_KYC_ID_TYPE: KycIdTypeCode = "1";

export function isKycIdTypeCode(value: unknown): value is KycIdTypeCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(KYC_ID_TYPES, value);
}

/** For customer-facing pickers and error messages. */
export function listKycIdTypes(): KycIdType[] {
  return Object.values(KYC_ID_TYPES);
}

export interface IdValidationResult {
  ok: boolean;
  /** Normalised value to send to the provider and store. */
  value?: string;
  code?: "ID_TYPE_INVALID" | "ID_NUMBER_INVALID" | "ID_EXPIRY_REQUIRED";
  message?: string;
}

/**
 * Validate a submitted identity document.
 *
 * NIN is checked strictly because NIMC publishes the format. Everything else gets
 * a sanity check only — see the note above on why a stricter regex would do more
 * harm than good.
 */
export function validateKycId(input: {
  idType?: unknown;
  idNumber?: unknown;
  idExpiryDate?: unknown;
}): IdValidationResult {
  const rawType = input.idType == null || input.idType === "" ? DEFAULT_KYC_ID_TYPE : input.idType;
  if (!isKycIdTypeCode(rawType)) {
    return {
      ok: false,
      code: "ID_TYPE_INVALID",
      message:
        `Choose a valid ID type: ${listKycIdTypes().map((t) => `${t.code} (${t.label})`).join(", ")}.`,
    };
  }
  const type = KYC_ID_TYPES[rawType];

  const number = String(input.idNumber ?? "").trim();
  if (!number) {
    return { ok: false, code: "ID_NUMBER_INVALID", message: `Enter your ${type.label} number.` };
  }

  if (type.code === "1") {
    if (!/^\d{11}$/.test(number)) {
      return { ok: false, code: "ID_NUMBER_INVALID", message: "Your NIN must be exactly 11 digits." };
    }
  } else {
    // Letters, digits, spaces and hyphens; 4–20 characters. Wide on purpose.
    if (!/^[A-Za-z0-9][A-Za-z0-9 -]{2,19}$/.test(number)) {
      return {
        ok: false,
        code: "ID_NUMBER_INVALID",
        message: `That doesn't look like a valid ${type.label} number. Enter it exactly as printed on the document.`,
      };
    }
  }

  if (type.requiresExpiry && !String(input.idExpiryDate ?? "").trim()) {
    return {
      ok: false,
      code: "ID_EXPIRY_REQUIRED",
      message: `An expiry date is required for a ${type.label}.`,
    };
  }

  return { ok: true, value: number };
}
