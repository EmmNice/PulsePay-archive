import { randomInt } from "node:crypto";

export const STAFF_ID_PREFIX = "PP";

export const STAFF_ID_DIGITS = 4;

export const STAFF_ID_SPACE = 10 ** STAFF_ID_DIGITS;

export const STAFF_ID_PATTERN = new RegExp(`^${STAFF_ID_PREFIX}\\d{${STAFF_ID_DIGITS}}$`);

export const LEGACY_STAFF_ID_PATTERN = /^PP-20\d{2}-\d{4}$/;

export function formatStaffId(sequence: number): string {
  if (!Number.isInteger(sequence) || sequence < 0 || sequence >= STAFF_ID_SPACE) {
    throw new Error(`Staff ID number must be an integer in 0..${STAFF_ID_SPACE - 1}, got ${sequence}`);
  }
  return `${STAFF_ID_PREFIX}${String(sequence).padStart(STAFF_ID_DIGITS, "0")}`;
}

export function isCurrentStaffId(value: unknown): boolean {
  return typeof value === "string" && STAFF_ID_PATTERN.test(value);
}

export function isLegacyStaffId(value: unknown): boolean {
  return typeof value === "string" && LEGACY_STAFF_ID_PATTERN.test(value);
}

export function isStaffId(value: unknown): boolean {
  return isCurrentStaffId(value) || isLegacyStaffId(value);
}

export function normaliseStaffId(value: string | null | undefined): string | null {
  const raw = String(value ?? "").trim().toUpperCase();
  return isStaffId(raw) ? raw : null;
}

export function generateStaffId(taken: Iterable<string | null | undefined>): string {
  const used = new Set<string>();
  for (const t of taken) {
    const n = String(t ?? "").trim().toUpperCase();
    if (n) used.add(n);
  }

  const attempts = Math.min(STAFF_ID_SPACE, used.size * 4 + 64);
  for (let i = 0; i < attempts; i += 1) {
    const candidate = formatStaffId(randomInt(0, STAFF_ID_SPACE));
    if (!used.has(candidate)) return candidate;
  }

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

export const ADMIN_STATUSES = ["ACTIVE", "SUSPENDED"] as const;
export type AdminStatus = (typeof ADMIN_STATUSES)[number];

export function isAdminStatus(value: unknown): value is AdminStatus {
  return typeof value === "string" && (ADMIN_STATUSES as readonly string[]).includes(value);
}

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

export const ASSIGNABLE_DEPARTMENTS: readonly AdminDepartment[] = ADMIN_DEPARTMENTS.filter(
  (d) => d !== "UNASSIGNED",
);

export function isAdminDepartment(value: unknown): value is AdminDepartment {
  return typeof value === "string" && (ADMIN_DEPARTMENTS as readonly string[]).includes(value);
}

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

export const ADMIN_FULL_NAME_MAX = 120;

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
