import { normalizeGenderLabel } from "../psb-format.js";
import { encryptPii, decryptPii } from "../kyc.js";
import { isCompleteNigerianMsisdn } from "@workspace/nigeria";

const BVN_RE = /^\d{11}$/;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export interface DirectorInput {
  firstName?: unknown;
  lastName?: unknown;
  otherNames?: unknown;
  address?: unknown;
  gender?: unknown;
  dateOfBirth?: unknown;
  email?: unknown;
  phoneNo?: unknown;
  bankVerificationNumber?: unknown;
  role?: unknown;
  identificationType?: unknown;
  nationalIdentityNo?: unknown;
  nationality?: unknown;
  pep?: unknown;
}

export interface StoredDirector {
  firstName: string;
  lastName: string;
  otherNames?: string;
  address: string;
  gender: string;
  dateOfBirth: string;
  email: string;
  phoneNo: string;
  bvnEncrypted: string;
  bvnLast4: string;
  role?: string;
  identificationType?: string;
  nationalIdentityNo?: string;
  nationality?: string;
  pep?: boolean;
}

export type MaskedDirector = Omit<StoredDirector, "bvnEncrypted" | "bvnLast4"> & {
  bvnMasked: string;
};

export type DirectorValidation =
  | { ok: true; directors: DirectorInput[] }
  | { ok: false; code: string; message: string };

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function normaliseDirectorDob(value: unknown): string | null {
  const raw = str(value).replace(/\//g, "-");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const d = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  if (d.toISOString().slice(0, 10) !== raw) return null;

  const years = (Date.now() - d.getTime()) / (365.25 * 24 * 60 * 60 * 1000);
  if (years < 18 || years > 100) return null;
  return raw;
}

export function validateDirectors(raw: unknown): DirectorValidation {
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      code: "DIRECTORS_REQUIRED",
      message: "Add at least one director. Your bank requires this for a business account.",
    };
  }
  if (raw.length > 20) {
    return { ok: false, code: "TOO_MANY_DIRECTORS", message: "You can list up to 20 directors." };
  }

  const seenBvns = new Set<string>();

  for (let i = 0; i < raw.length; i++) {
    const d = (raw[i] ?? {}) as DirectorInput;
    const at = `Director ${i + 1}`;

    if (!str(d.firstName)) return bad("DIRECTOR_FIRST_NAME", `${at}: first name is required.`);
    if (!str(d.lastName)) return bad("DIRECTOR_LAST_NAME", `${at}: last name is required.`);
    if (!str(d.address)) return bad("DIRECTOR_ADDRESS", `${at}: address is required.`);

    if (!normalizeGenderLabel(d.gender as string | number | null | undefined)) {
      return bad("DIRECTOR_GENDER", `${at}: select male or female.`);
    }
    if (!normaliseDirectorDob(d.dateOfBirth)) {
      return bad(
        "DIRECTOR_DOB",
        `${at}: enter a valid date of birth (YYYY-MM-DD). A director must be at least 18.`,
      );
    }
    if (!EMAIL_RE.test(str(d.email))) {
      return bad("DIRECTOR_EMAIL", `${at}: enter a valid email address.`);
    }
    if (!isCompleteNigerianMsisdn(str(d.phoneNo))) {
      return bad("DIRECTOR_PHONE", `${at}: enter a valid Nigerian phone number.`);
    }

    const bvn = str(d.bankVerificationNumber).replace(/\D/g, "");
    if (!BVN_RE.test(bvn)) {
      return bad("DIRECTOR_BVN", `${at}: a BVN is 11 digits.`);
    }
    if (seenBvns.has(bvn)) {
      return bad("DIRECTOR_BVN_DUPLICATE", `${at}: this BVN is already used by another director.`);
    }
    seenBvns.add(bvn);
  }

  return { ok: true, directors: raw as DirectorInput[] };
}

function bad(code: string, message: string): DirectorValidation {
  return { ok: false, code, message };
}

export function toStoredDirectors(directors: DirectorInput[]): StoredDirector[] {
  return directors.map((d) => {
    const bvn = str(d.bankVerificationNumber).replace(/\D/g, "");
    const stored: StoredDirector = {
      firstName: str(d.firstName),
      lastName: str(d.lastName),
      address: str(d.address),
      gender: normalizeGenderLabel(d.gender as string | number | null | undefined) ?? "",
      dateOfBirth: normaliseDirectorDob(d.dateOfBirth) ?? "",
      email: str(d.email),
      phoneNo: str(d.phoneNo),
      bvnEncrypted: encryptPii(bvn),
      bvnLast4: bvn.slice(-4),
    };
    const otherNames = str(d.otherNames);
    if (otherNames) stored.otherNames = otherNames;
    const role = str(d.role);
    if (role) stored.role = role;
    const idType = str(d.identificationType);
    if (idType) stored.identificationType = idType;
    const nin = str(d.nationalIdentityNo);
    if (nin) stored.nationalIdentityNo = nin;
    const nationality = str(d.nationality);
    if (nationality) stored.nationality = nationality;
    if (typeof d.pep === "boolean") stored.pep = d.pep;
    return stored;
  });
}

export function serialiseDirectors(directors: DirectorInput[]): string {
  return JSON.stringify(toStoredDirectors(directors));
}

export function maskStoredDirectors(column: string | null | undefined): MaskedDirector[] {
  if (!column) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(column);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  return parsed.map((row: any) => {
    const last4 =
      str(row?.bvnLast4) ||
      str(row?.bvn).replace(/\D/g, "").slice(-4) ||
      str(row?.bankVerificationNumber).replace(/\D/g, "").slice(-4);

    const masked: MaskedDirector = {
      firstName: str(row?.firstName),
      lastName: str(row?.lastName),
      address: str(row?.address),
      gender: str(row?.gender),
      dateOfBirth: str(row?.dateOfBirth),
      email: str(row?.email),
      phoneNo: str(row?.phoneNo),
      bvnMasked: last4 ? `•••••••${last4}` : "",
    };
    const otherNames = str(row?.otherNames);
    if (otherNames) masked.otherNames = otherNames;
    const role = str(row?.role);
    if (role) masked.role = role;
    const idType = str(row?.identificationType);
    if (idType) masked.identificationType = idType;
    const nin = str(row?.nationalIdentityNo);
    if (nin) masked.nationalIdentityNo = nin;
    const nationality = str(row?.nationality);
    if (nationality) masked.nationality = nationality;
    if (typeof row?.pep === "boolean") masked.pep = row.pep;
    return masked;
  });
}

export interface CorporateMemberWire {
  firstName: string;
  lastName: string;
  otherNames?: string;
  address: string;
  gender: string;
  dateOfBirth: string;
  email: string;
  phoneNo: string;
  bankVerificationNumber: string;
  nationalIdentityNo?: string;
  identificationType?: string;
  nationality?: string;
}

export function decryptDirectorBvns(
  column: string | null | undefined,
): CorporateMemberWire[] {
  if (!column) return [];
  let parsed: any[] = [];
  try {
    const p = JSON.parse(column);
    parsed = Array.isArray(p) ? p : [];
  } catch {
    return [];
  }

  return parsed.map((row: any) => {
    let bvn = "";
    if (str(row?.bvnEncrypted)) {
      try {
        bvn = decryptPii(str(row.bvnEncrypted));
      } catch {
        bvn = "";
      }
    } else {
      bvn = str(row?.bvn).replace(/\D/g, "") || str(row?.bankVerificationNumber).replace(/\D/g, "");
    }

    const member: CorporateMemberWire = {
      firstName: str(row?.firstName),
      lastName: str(row?.lastName),
      address: str(row?.address),
      gender: str(row?.gender),
      dateOfBirth: str(row?.dateOfBirth),
      email: str(row?.email),
      phoneNo: str(row?.phoneNo),
      bankVerificationNumber: bvn,
    };
    const otherNames = str(row?.otherNames);
    if (otherNames) member.otherNames = otherNames;
    const nin = str(row?.nationalIdentityNo);
    if (nin) member.nationalIdentityNo = nin;
    const idType = str(row?.identificationType);
    if (idType) member.identificationType = idType;
    const nationality = str(row?.nationality);
    if (nationality) member.nationality = nationality;
    return member;
  });
}
