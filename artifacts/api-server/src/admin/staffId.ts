/**
 * Admin staff IDs — `PP0234`.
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
 * ## The format
 *
 *     PPNNNN        PP0234
 *
 *   `PP`    PulsePay. Fixed, so an id is recognisable out of context — pasted into a ticket, read
 *           over a phone line, or found in a log with no surrounding schema.
 *   `NNNN`  four digits, drawn at RANDOM and zero-padded. `PP0234`, not `PP234`: fixed width keeps
 *           text sorting sane in the spreadsheets and exports these end up in, where `10` sorts
 *           before `9`.
 *
 * ## Why random rather than sequential, and what that costs
 *
 * This was `PP-2026-0001`, a per-year sequence. It was replaced on instruction, and the instruction
 * is a reasonable one: a sequence publishes facts nobody asked it to publish. `PP-2026-0001` says
 * "first admin ever hired", `PP-2026-0002` says "second", and the gap between two ids tells an
 * outsider how many people were onboarded between them. Staff IDs appear in review queues and
 * compliance exports, so that is organisational information leaking through an identifier, and the
 * embedded year dates every officer on sight.
 *
 * What is genuinely lost is sanity-checking. A sequence lets an operator notice that `PP-2026-8842`
 * cannot be right when only forty admins exist, and makes a transposed digit obvious. Random ids
 * give that up: `PP8842` and `PP8482` are equally plausible, so a mistyped id can silently name a
 * different officer.
 *
 * That loss is mitigated, not ignored:
 *
 *   - allocation refuses any id already issued — including ids that have been RETIRED and ids
 *     recorded in the append-only audit trail — so a live id never denotes two people;
 *   - a mistyped id overwhelmingly hits nothing at all, because the roll is tiny against 10,000;
 *   - the console resolves an id to a name wherever it displays one, so the check happens against
 *     something a human can actually verify.
 *
 * ## Legacy ids are still READ, and must stay readable
 *
 * `PP-2026-0001` and `PP-2026-0002` were issued and are sitting in `admin_audit_logs`, which is
 * append-only and UPDATE-blocked by a database trigger. Those rows are evidence: they name the
 * officer who took an action at the time they took it, and rewriting them would be editing an audit
 * trail to match a cosmetic decision made afterwards.
 *
 * So the legacy shape stays VALID for reading and matching, and is refused only for MINTING. The
 * profile keeps its former ids in `previous_staff_ids`, which is what lets an old audit line still
 * resolve to a person, and what stops a retired id from being handed to somebody new.
 *
 * ## Pure by design
 *
 * No database import. Generation, parsing and validation are decided here and tested without a
 * connection; `issueAdminProfile` in `adminProfile.ts` owns the one part that needs the database,
 * which is knowing which ids are already taken.
 */
import { randomInt } from "node:crypto";

/** The fixed prefix. `PP` for PulsePay. */
export const STAFF_ID_PREFIX = "PP";

/**
 * Digits in the number.
 *
 * Four gives 10,000 possible ids, which is far more than a staff roll will ever hold — the number is
 * an identifier, not a capacity plan. Widening it later is safe for NEW ids but would break the text
 * sort order of every id already stored, so it is fixed deliberately rather than tuned.
 */
export const STAFF_ID_DIGITS = 4;

/** How many distinct ids the format can express. */
export const STAFF_ID_SPACE = 10 ** STAFF_ID_DIGITS;

/** The canonical shape: `PP` followed by exactly four digits. */
export const STAFF_ID_PATTERN = new RegExp(`^${STAFF_ID_PREFIX}\\d{${STAFF_ID_DIGITS}}$`);

/**
 * The shape that USED to be minted: `PP-2026-0001`.
 *
 * Still recognised, because ids in this shape were issued and are recorded in an append-only audit
 * table that cannot be rewritten. The year is `20\d\d` rather than `\d{4}` — an id dated 1970 was
 * never issued by this code and accepting it would only widen what counts as a staff ID.
 */
export const LEGACY_STAFF_ID_PATTERN = /^PP-20\d{2}-\d{4}$/;

/** Build an id from its number. Throws on anything that cannot be represented. */
export function formatStaffId(sequence: number): string {
  if (!Number.isInteger(sequence) || sequence < 0 || sequence >= STAFF_ID_SPACE) {
    throw new Error(`Staff ID number must be an integer in 0..${STAFF_ID_SPACE - 1}, got ${sequence}`);
  }
  return `${STAFF_ID_PREFIX}${String(sequence).padStart(STAFF_ID_DIGITS, "0")}`;
}

/** Is this a staff ID this code would mint today? */
export function isCurrentStaffId(value: unknown): boolean {
  return typeof value === "string" && STAFF_ID_PATTERN.test(value);
}

/** Is this one of the ids issued under the old `PP-YYYY-NNNN` scheme? */
export function isLegacyStaffId(value: unknown): boolean {
  return typeof value === "string" && LEGACY_STAFF_ID_PATTERN.test(value);
}

/**
 * Is this a well-formed staff ID, of EITHER generation?
 *
 * Both, deliberately. This is the predicate used to validate stored values, filter operator input
 * and decide whether an audit row names an officer — and a legacy id in an audit row names an
 * officer just as well as a current one. Narrowing this to the new shape would make two real
 * officers' entire history read as unattributed.
 */
export function isStaffId(value: unknown): boolean {
  return isCurrentStaffId(value) || isLegacyStaffId(value);
}

/**
 * Normalise operator input before comparing it to a stored id.
 *
 * Upper-cases and trims, and nothing else. It deliberately does NOT insert hyphens, strip them, or
 * pad a short number: `PP234` is not `PP0234` as far as this is concerned, because guessing what
 * somebody meant is how a search lands on the wrong officer. It exists so that `pp0234` typed into
 * a filter box matches, which is a difference in typing, not in meaning.
 */
export function normaliseStaffId(value: string | null | undefined): string | null {
  const raw = String(value ?? "").trim().toUpperCase();
  return isStaffId(raw) ? raw : null;
}

/**
 * A fresh staff ID that is not in `taken`.
 *
 * ## Why the whole taken set, not a count
 *
 * `taken` must include every id ever issued — live profiles, ids retired by the format change, and
 * the ids recorded in `admin_audit_logs`. Reissuing any of them would put two officers behind one
 * identity in a table that cannot be corrected, which is the one outcome an audit trail must never
 * produce. It is cheap to be thorough here: this runs a handful of times a year.
 *
 * ## Why `crypto.randomInt` and not `Math.random`
 *
 * Not for secrecy — a staff ID is not a credential and is printed in queues. It is for the uniform,
 * unbiased draw: `Math.floor(Math.random() * n)` is fine in practice but `randomInt` is exactly the
 * function for "an integer in a range" and cannot be got subtly wrong.
 *
 * ## Exhaustion
 *
 * Throws rather than looping for ever or widening the format. With 10,000 ids and a staff roll in
 * the tens this is unreachable, and if it ever is reached the honest answer is that the format needs
 * a deliberate decision, not that onboarding should hang.
 */
export function generateStaffId(taken: Iterable<string | null | undefined>): string {
  const used = new Set<string>();
  for (const t of taken) {
    const n = String(t ?? "").trim().toUpperCase();
    if (n) used.add(n);
  }

  /*
   * Attempts scaled to how full the space is, so a nearly-full roll still terminates instead of
   * relying on luck. `+ 64` keeps the small-roll case generous without ever being unbounded.
   */
  const attempts = Math.min(STAFF_ID_SPACE, used.size * 4 + 64);
  for (let i = 0; i < attempts; i += 1) {
    const candidate = formatStaffId(randomInt(0, STAFF_ID_SPACE));
    if (!used.has(candidate)) return candidate;
  }

  /*
   * Exhaustive sweep before giving up. Random draws can miss a free id when the space is crowded,
   * and refusing to onboard an admin while ids are genuinely available would be a bug in this
   * function rather than a real limit.
   */
  for (let n = 0; n < STAFF_ID_SPACE; n += 1) {
    const candidate = formatStaffId(n);
    if (!used.has(candidate)) return candidate;
  }

  throw new Error(
    `Staff IDs are exhausted — all ${STAFF_ID_SPACE} ids in the ${STAFF_ID_PREFIX}NNNN format are ` +
      `issued. Widen STAFF_ID_DIGITS deliberately: every stored id's text sort order depends on ` +
      `the width.`,
  );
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
