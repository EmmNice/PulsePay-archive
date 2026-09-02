/**
 * Company directors on a KYB application.
 *
 * ## Why this module exists rather than a `JSON.stringify` at the call site
 *
 * The schema comment on `business_verifications.directors` has always said
 * "Never raw BVNs". Nothing enforced it. The submit route did:
 *
 *     directors: directors ? JSON.stringify(directors) : null
 *
 * so a client posting `[{ name, bvn: "22222222222" }]` wrote **plaintext BVNs
 * into a text column**, and the admin queue `JSON.parse`d them and handed them
 * to the browser wholesale. Meanwhile a *customer's* own BVN goes through
 * `encryptPii` into `users.bvn_encrypted` (AES-256-GCM, per-value IV) and is
 * stripped from every API response by `safeUser`.
 *
 * That asymmetry is the bug. A director's BVN is exactly as sensitive as the
 * account holder's — arguably more, because the director never signed up here
 * and has no relationship with us to consent to it. So this module makes the
 * careful path the only path: validation, encryption and masking live together,
 * and the route cannot serialise a director without going through them.
 *
 * ## The three representations, and which may leave the process
 *
 *   DirectorInput   what a client sends.        Contains a plaintext BVN.
 *   StoredDirector  what goes in the database.  Contains ciphertext + last 4.
 *   MaskedDirector  what any reader gets back.  Contains neither.
 *
 * `decryptDirectorBvns` exists for exactly one caller — the 9PSB corporate
 * submission, which needs `bankVerificationNumber` in cleartext on the wire. It
 * is deliberately verbose to call and returns a throwaway value that must not be
 * stored or logged.
 *
 * ## Why validation is this strict
 *
 * 9PSB's `CorporateMember` marks firstName, lastName, address, gender,
 * dateOfBirth, email, phoneNo and bankVerificationNumber as mandatory. Their
 * failure response is a generic "Validation failed" that names no field, so an
 * application missing one of these is rejected with nothing an admin or a
 * customer can act on. Catching it here means the customer is told which
 * director and which field, while they are still looking at the form.
 */
import { normalizeGenderLabel } from "../psb-format.js";
import { encryptPii, decryptPii } from "../kyc.js";
import { isCompleteNigerianMsisdn } from "@workspace/nigeria";

/** A BVN is 11 digits. Same rule the individual KYC flow applies. */
const BVN_RE = /^\d{11}$/;

/**
 * Deliberately permissive.
 *
 * A stricter pattern rejects addresses that real people have — plus signs in
 * corporate mailboxes, apostrophes in Irish surnames on a company email. The
 * purpose here is to catch "the field is blank or obviously not an email", not
 * to adjudicate RFC 5322. 9PSB will have its own opinion, and its rejection
 * arrives with the field named because we pass the value through unchanged.
 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** What a client may send for one director. */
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
  /** Free text — "Managing Director", "Company Secretary". Ours, not 9PSB's. */
  role?: unknown;
  identificationType?: unknown;
  nationalIdentityNo?: unknown;
  nationality?: unknown;
  pep?: unknown;
}

/** What is persisted. The BVN is ciphertext; there is no plaintext field. */
export interface StoredDirector {
  firstName: string;
  lastName: string;
  otherNames?: string;
  address: string;
  /** Canonical "male" | "female". Converted to 9PSB's 0/1 at the boundary. */
  gender: string;
  dateOfBirth: string;
  email: string;
  phoneNo: string;
  /** AES-256-GCM, `iv:authTag:ciphertext`. Never returned to any client. */
  bvnEncrypted: string;
  /**
   * The last four digits, in clear.
   *
   * Kept because a compliance reviewer and a support agent both need to confirm
   * "is this the director you mean?" without the number being recoverable, and
   * because without it every admin screen would have to decrypt — which would
   * put plaintext BVNs back on the wire, the exact thing this avoids.
   */
  bvnLast4: string;
  role?: string;
  identificationType?: string;
  nationalIdentityNo?: string;
  nationality?: string;
  pep?: boolean;
}

/** What any reader — customer or admin — is allowed to see. */
export type MaskedDirector = Omit<StoredDirector, "bvnEncrypted" | "bvnLast4"> & {
  /** e.g. "•••••••1234". Presentation only; never parsed. */
  bvnMasked: string;
};

export type DirectorValidation =
  | { ok: true; directors: DirectorInput[] }
  | { ok: false; code: string; message: string };

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * A director's date of birth, checked by PARSING rather than by shape.
 *
 * A regex only proves the string looks like a date — "9999-99-99" passes one.
 * The age bounds are the actual point: a director born last year is a typo, and
 * one born 200 years ago is a different typo, and both would be accepted by any
 * format check. Returns the canonical `YYYY-MM-DD` or null.
 */
export function normaliseDirectorDob(value: unknown): string | null {
  const raw = str(value).replace(/\//g, "-");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const d = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  // Reject a date that rolled over, e.g. 2000-02-31 becoming 2 March.
  if (d.toISOString().slice(0, 10) !== raw) return null;

  const years = (Date.now() - d.getTime()) / (365.25 * 24 * 60 * 60 * 1000);
  if (years < 18 || years > 100) return null;
  return raw;
}

/**
 * Validate the director list a client sent.
 *
 * Errors name the position ("Director 2") because a customer filling in three
 * directors cannot act on "a director is missing a field". Positions are
 * 1-based for the same reason.
 */
export function validateDirectors(raw: unknown): DirectorValidation {
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      code: "DIRECTORS_REQUIRED",
      message: "Add at least one director. Your bank requires this for a business account.",
    };
  }
  /*
   * A ceiling, because this array is serialised into a single text column and
   * forwarded to 9PSB as `directors[N].*` form fields. Twenty is far above any
   * real board and well below anything that would make the payload a problem.
   */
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
    /*
     * Two directors cannot share a BVN — a BVN identifies one human. Catching it
     * here matters because the duplicate is almost always a copy-paste while
     * filling the second director, and 9PSB would reject the whole application
     * for it without saying which two collided.
     */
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

/**
 * Turn validated input into the stored form, encrypting each BVN.
 *
 * Call `validateDirectors` first — this trusts its output and will happily
 * encrypt nonsense. Splitting them keeps the error messages in one place instead
 * of duplicating them here.
 */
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
    // Optional fields are omitted rather than stored as "", because
    // 9PSB's appendMember skips undefined/null/"" and a present-but-empty field
    // reads as "we asked and they said nothing" rather than "we did not ask".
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

/** The database column value. One place that decides what persistence looks like. */
export function serialiseDirectors(directors: DirectorInput[]): string {
  return JSON.stringify(toStoredDirectors(directors));
}

/**
 * Parse a stored column into something safe to send to a client.
 *
 * Tolerant of the column being null, empty, malformed, or holding a
 * pre-encryption shape with a plaintext `bvn` — this table predates the
 * encryption, so a legacy row must be masked rather than leaked or crashed on.
 * Returns [] rather than throwing, because an admin queue that 500s because one
 * row is odd is worse than one that shows the row without a BVN.
 */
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
      // Legacy plaintext shape. Masked here so it stops leaking from this call
      // onward, even though the column itself still needs a migration.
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

/**
 * Exactly the fields 9PSB's `CorporateMember` accepts, and nothing else.
 *
 * ⚠ THIS SHAPE IS A WIRE CONTRACT, NOT A CONVENIENCE TYPE.
 *
 * `appendMember` in psb-waas.ts iterates the object's own keys and emits a form
 * field `directors[N].<key>` for each one. So any extra property here becomes an
 * unexpected field in the multipart body — spreading our internal shape would
 * literally have sent `directors[0].bvnMasked` and `directors[0].role` to 9PSB.
 * Every property below is one they document.
 */
export interface CorporateMemberWire {
  firstName: string;
  lastName: string;
  otherNames?: string;
  address: string;
  /** 9PSB take a label here; the numeric 0/1 coding is for other endpoints. */
  gender: string;
  dateOfBirth: string;
  email: string;
  phoneNo: string;
  bankVerificationNumber: string;
  nationalIdentityNo?: string;
  identificationType?: string;
  nationality?: string;
}

/**
 * Decrypt director BVNs and map them onto 9PSB's wire shape.
 * **One caller only — the corporate submission.**
 *
 * The return value is transient: it exists to be written into a multipart body
 * and then dropped. Do not persist it, do not log it, do not put it in an error
 * message, and do not return it from a route.
 *
 * A director whose BVN cannot be decrypted is returned with an EMPTY
 * `bankVerificationNumber` rather than being dropped. Dropping one would silently
 * change the composition of the board being submitted, so 9PSB would validate a
 * different company than the one compliance approved. An empty mandatory field is
 * detectable — and the caller checks for it and refuses — whereas a missing
 * director is not.
 *
 * `pep` is deliberately NOT forwarded. 9PSB type it as a string but document no
 * accepted values, and this is an optional field: sending a guessed spelling of
 * "politically exposed person" risks a validation failure on a field nobody
 * needed. It stays in our own record for the compliance reviewer. One line to add
 * if 9PSB ever specify it.
 */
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
      // Legacy row written before encryption existed.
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
    // Omitted rather than sent empty — appendMember skips undefined, and an empty
    // string reads to a validator as "supplied, and blank".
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
