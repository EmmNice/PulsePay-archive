/**
 * Admin staff IDs — `PP-2026-0012`.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What this is for
 *
 * An audit line has to name the officer who took the action, and until now the only things available
 * to name them with were `users.id` (a uuid nobody can read out over the phone) and their email
 * address. Both are wrong for the job:
 *
 *   - a uuid in a compliance export tells a regulator nothing and cannot be cross-referenced
 *     against a staffing record;
 *   - an email is personal data, it changes when somebody's name changes, and it is reused —
 *     printing it in every queue means every customer-facing screen leaks the reviewer's identity.
 *
 * A staff ID is a stable, non-personal, human-readable handle. It is the thing that appears in the
 * audit trail, in the review queues, and next to the operator's own name in the console, so all
 * three can be reconciled without anybody publishing an email address or a uuid.
 *
 * ## The format, and why each part of it
 *
 *     PP-YYYY-NNNN        PP-2026-0012
 *
 *   `PP`    PulsePay. Fixed, so an id is recognisable out of context — pasted into a ticket, read
 *           over a phone line, or found in a log with no surrounding schema.
 *   `YYYY`  the year the admin was ONBOARDED, not the current year. It never changes after issue.
 *           This is what makes the number below meaningful: `0012` alone would be ambiguous across
 *           years, and a rolling counter would eventually collide with a reissued id.
 *   `NNNN`  a per-year sequence, zero-padded to four. Padding matters because these get sorted as
 *           text in spreadsheets and exports, where `10` sorts before `9`.
 *
 * Deliberately NOT random. A random id would be simpler to generate and impossible to sanity-check:
 * an operator cannot tell whether `PP-2026-8842` is plausible when only forty admins exist, and a
 * transposed digit would silently name a different officer. A sequence makes both obvious.
 *
 * ## Pure by design
 *
 * No database import. Parsing, formatting and validation are decided here and tested without a
 * connection; `allocateStaffId` in `adminProfile.ts` owns the one part that needs a transaction,
 * which is picking the next number without two concurrent invitations taking the same one.
 */

/** The fixed prefix. `PP` for PulsePay. */
export const STAFF_ID_PREFIX = "PP";

/**
 * Digits in the per-year sequence.
 *
 * Four gives 9,999 admins in a single year. If that is ever reached the allocator throws rather
 * than widening or wrapping: a fifth digit would break every stored id's sort order, and wrapping
 * would hand out an id that already belongs to somebody — which in an audit trail means two
 * officers' actions become indistinguishable.
 */
export const STAFF_ID_SEQUENCE_DIGITS = 4;

/** The largest sequence number a year can hold. */
export const STAFF_ID_MAX_SEQUENCE = 10 ** STAFF_ID_SEQUENCE_DIGITS - 1;

/**
 * The canonical shape.
 *
 * Anchored at both ends, and the year is `20\d\d` rather than `\d{4}` — a staff ID dated 1970 or
 * 9999 is a bug in whatever produced it, and accepting it here would put an obviously wrong value
 * into the audit trail where it can never be corrected.
 */
export const STAFF_ID_PATTERN = new RegExp(
  `^${STAFF_ID_PREFIX}-20\\d{2}-\\d{${STAFF_ID_SEQUENCE_DIGITS}}$`,
);

export interface StaffIdParts {
  year: number;
  sequence: number;
}

/** Build an id from its parts. Throws on anything that cannot be represented. */
export function formatStaffId(year: number, sequence: number): string {
  if (!Number.isInteger(year) || year < 2000 || year > 2099) {
    throw new Error(`Staff ID year must be a four-digit year in this century, got ${year}`);
  }
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > STAFF_ID_MAX_SEQUENCE) {
    throw new Error(
      `Staff ID sequence must be between 1 and ${STAFF_ID_MAX_SEQUENCE}, got ${sequence}`,
    );
  }
  return `${STAFF_ID_PREFIX}-${year}-${String(sequence).padStart(STAFF_ID_SEQUENCE_DIGITS, "0")}`;
}

/** Is this a well-formed staff ID? */
export function isStaffId(value: unknown): boolean {
  return typeof value === "string" && STAFF_ID_PATTERN.test(value);
}

/**
 * Split an id back into its parts, or null when it is not one.
 *
 * Returns null rather than throwing because the common caller is a filter over stored data, where
 * a malformed value is something to report rather than a crash.
 */
export function parseStaffId(value: unknown): StaffIdParts | null {
  if (!isStaffId(value)) return null;
  const [, year, sequence] = (value as string).split("-");
  return { year: Number(year), sequence: Number(sequence) };
}

/**
 * Normalise operator input before comparing it to a stored id.
 *
 * Upper-cases and trims, and nothing else. It deliberately does NOT insert missing hyphens or pad a
 * short number: `PP-2026-12` is not `PP-2026-0012` as far as this is concerned, because guessing
 * what somebody meant is how a search lands on the wrong officer. It exists so that `pp-2026-0012`
 * typed into a filter box matches, which is a difference in typing, not in meaning.
 */
export function normaliseStaffId(value: string | null | undefined): string | null {
  const raw = String(value ?? "").trim().toUpperCase();
  return isStaffId(raw) ? raw : null;
}

/**
 * The next id for a year, given the ids already issued in it.
 *
 * Takes the whole set rather than a count. A count would be wrong the moment an id is ever removed
 * — the next allocation would reuse a number that is still sitting in an immutable audit row, and
 * two officers would share an identity in the trail. `max + 1` cannot do that.
 *
 * Ignores ids from other years and anything malformed, so a hand-edited row cannot stall allocation.
 */
export function nextStaffId(year: number, existing: readonly (string | null | undefined)[]): string {
  let highest = 0;
  for (const candidate of existing) {
    const parts = parseStaffId(candidate);
    if (!parts || parts.year !== year) continue;
    if (parts.sequence > highest) highest = parts.sequence;
  }
  if (highest >= STAFF_ID_MAX_SEQUENCE) {
    throw new Error(
      `Staff IDs for ${year} are exhausted (${STAFF_ID_MAX_SEQUENCE} issued). Widen ` +
        `STAFF_ID_SEQUENCE_DIGITS deliberately — every stored id's sort order depends on the width.`,
    );
  }
  return formatStaffId(year, highest + 1);
}

// ── The other required fields ────────────────────────────────────────────────

/**
 * Portal status. Separate from `users.isSuspended`, and the distinction is load-bearing.
 *
 * In this data model an admin is also a customer — the flags live on their `users` row. So
 * `users.isSuspended` suspends a person's WALLET, and using it to revoke console access would
 * freeze their own money as a side effect of an HR decision. This status revokes the console and
 * nothing else.
 *
 * `SUSPENDED` is enforced in the admin gate, not merely displayed. A status field that does not
 * change what the system permits is decoration, and worse than absent: it reads as a control.
 */
export const ADMIN_STATUSES = ["ACTIVE", "SUSPENDED"] as const;
export type AdminStatus = (typeof ADMIN_STATUSES)[number];

export function isAdminStatus(value: unknown): value is AdminStatus {
  return typeof value === "string" && (ADMIN_STATUSES as readonly string[]).includes(value);
}

/**
 * The department an admin belongs to.
 *
 * A closed list rather than free text. Free text produces "Compliance", "compliance", "Compliance
 * Dept" and "Comp." in the same column within a month, and a compliance export that groups by
 * department then under-reports every one of them. `UNASSIGNED` exists for one reason: the
 * backfill of admins who already existed before this field did, so the column can be NOT NULL from
 * the start rather than nullable for ever. It is not offered when creating a new admin.
 */
export const ADMIN_DEPARTMENTS = [
  "COMPLIANCE",
  "FINANCE",
  "CUSTOMER_SUPPORT",
  "OPERATIONS",
  "ENGINEERING",
  "RISK",
  "EXECUTIVE",
  "UNASSIGNED",
] as const;
export type AdminDepartment = (typeof ADMIN_DEPARTMENTS)[number];

/** Departments an operator may choose for a NEW admin. `UNASSIGNED` is backfill-only. */
export const ASSIGNABLE_DEPARTMENTS: readonly AdminDepartment[] = ADMIN_DEPARTMENTS.filter(
  (d) => d !== "UNASSIGNED",
);

export function isAdminDepartment(value: unknown): value is AdminDepartment {
  return typeof value === "string" && (ADMIN_DEPARTMENTS as readonly string[]).includes(value);
}

/**
 * Read a department off a request body.
 *
 * Upper-cases and swaps spaces for underscores, so "customer support" from a form arrives as
 * `CUSTOMER_SUPPORT`. Refuses `UNASSIGNED` explicitly: it is the backfill value, and letting a
 * caller select it would mean new admins could be created without the field this exists to require.
 */
export function readDepartment(raw: unknown): { department: AdminDepartment } | { error: string } {
  const value = String(raw ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_");
  if (!value) return { error: "Choose a department for this admin." };
  if (value === "UNASSIGNED") {
    return { error: "Choose a real department — UNASSIGNED is only for pre-existing records." };
  }
  if (!isAdminDepartment(value)) {
    return { error: `Department must be one of: ${ASSIGNABLE_DEPARTMENTS.join(", ")}` };
  }
  return { department: value };
}

/** Longest full name accepted. Matches the column and is comfortably above any real name. */
export const ADMIN_FULL_NAME_MAX = 120;

/**
 * Read an admin's full name off a request body.
 *
 * Required, because the audit trail is only useful if the staff ID resolves to a person. Collapses
 * internal whitespace so "Ada   Obi" and "Ada Obi" are one name rather than two records that look
 * identical in a list.
 *
 * Insists on at least two parts. A single word is almost always a half-filled form, and an audit
 * record naming "Ada" is not a record naming anybody — there will be another Ada.
 */
export function readFullName(raw: unknown): { fullName: string } | { error: string } {
  const value = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!value) return { error: "Enter the admin's full name." };
  if (value.length > ADMIN_FULL_NAME_MAX) {
    return { error: `Full name must be ${ADMIN_FULL_NAME_MAX} characters or fewer.` };
  }
  if (!/[A-Za-z]/.test(value)) return { error: "Enter the admin's full name." };
  if (value.split(" ").length < 2) {
    return { error: "Enter both first and last name, so the audit trail identifies one person." };
  }
  return { fullName: value };
}
