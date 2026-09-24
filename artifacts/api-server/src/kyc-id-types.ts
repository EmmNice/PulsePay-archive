export type KycIdTypeCode = "1" | "2" | "3" | "4";

export const NIN_ALWAYS_REQUIRED_MESSAGE =
  "Your NIN is required for Tier 2, whichever ID document you upload. Enter your 11-digit NIN and, " +
  "if you are uploading a different document, tell us which one it is as well.";

export interface KycIdType {
  code: KycIdTypeCode;
  label: string;
  requiresExpiry: boolean;
  hint: string;
}

export const KYC_ID_TYPES: Readonly<Record<KycIdTypeCode, KycIdType>> = {
  "1": { code: "1", label: "National ID (NIN)",        requiresExpiry: false, hint: "11 digits" },
  "2": { code: "2", label: "Driver's Licence",         requiresExpiry: true,  hint: "As printed on the licence" },
  "3": { code: "3", label: "Voter's Card",             requiresExpiry: true,  hint: "VIN as printed on the card" },
  "4": { code: "4", label: "International Passport",   requiresExpiry: true,  hint: "Passport number" },
} as const;

export const DEFAULT_KYC_ID_TYPE: KycIdTypeCode = "1";

export function isKycIdTypeCode(value: unknown): value is KycIdTypeCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(KYC_ID_TYPES, value);
}

export function listKycIdTypes(): KycIdType[] {
  return Object.values(KYC_ID_TYPES);
}

export interface IdValidationResult {
  ok: boolean;
  value?: string;
  code?: "ID_TYPE_INVALID" | "ID_NUMBER_INVALID" | "ID_EXPIRY_REQUIRED";
  message?: string;
}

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
