import { ASSIGNABLE_DEPARTMENTS, type AdminDepartment } from "../admin/staffId.js";

/*
 * ── WHICH DEPARTMENT A CASE OR CHAT IS WITH, AND WHO MAY OPEN IT ─────────────
 *
 * Every case and live chat starts with Customer Support. An agent can pass it to another
 * department (Engineering for a technical fault, Compliance for a KYC or AML question, and so on).
 * While it is with a department, only that department's staff can see or work it. Super admins
 * oversee every queue.
 *
 * A staff account's department is chosen when the admin is invited (staffRoutes.ts, readDepartment)
 * and is the only thing that decides this. Customer Support also includes anyone holding the
 * Support role, which is how the desk worked before departments.
 */

export const DEFAULT_DESK_DEPARTMENT: AdminDepartment = "CUSTOMER_SUPPORT";

export const DEPARTMENT_LABELS: Record<AdminDepartment, string> = {
  CUSTOMER_SUPPORT: "Customer Support",
  ENGINEERING: "Technical (Engineering)",
  COMPLIANCE: "Compliance",
  FINANCE: "Finance",
  RISK: "Risk",
  OPERATIONS: "Operations",
  EXECUTIVE: "Executive",
  UNASSIGNED: "Unassigned",
};

/** Departments a case or chat can be passed to. */
export const DESK_DEPARTMENTS: readonly AdminDepartment[] = ASSIGNABLE_DEPARTMENTS;

export function isDeskDepartment(value: unknown): value is AdminDepartment {
  return typeof value === "string" && (DESK_DEPARTMENTS as readonly string[]).includes(value);
}

export function departmentLabel(department: string | null | undefined): string {
  const d = (department || DEFAULT_DESK_DEPARTMENT) as AdminDepartment;
  return DEPARTMENT_LABELS[d] ?? d;
}

export interface DeskAgent {
  id: string;
  name: string;
  roles: readonly string[];
  department: string | null;
}

export function isSuperAdminAgent(agent: Pick<DeskAgent, "roles">): boolean {
  return agent.roles.includes("super_admin");
}

/** Whether this agent works the given department's queue. A null department is Customer Support. */
export function servesDepartment(agent: DeskAgent, department: string | null | undefined): boolean {
  if (isSuperAdminAgent(agent)) return true;
  const dept = department || DEFAULT_DESK_DEPARTMENT;
  if (agent.department === dept) return true;
  return dept === DEFAULT_DESK_DEPARTMENT && agent.roles.includes("support");
}

/**
 * The queues an agent can see, for filtering lists. `all` for super admins; otherwise their own
 * department, plus the Customer Support queue (department NULL) when they work it.
 */
export function deskScope(agent: DeskAgent): { all: true } | { all: false; departments: string[]; includeDefault: boolean } {
  if (isSuperAdminAgent(agent)) return { all: true };
  const includeDefault = servesDepartment(agent, DEFAULT_DESK_DEPARTMENT);
  const departments = new Set<string>();
  if (agent.department && agent.department !== "UNASSIGNED") departments.add(agent.department);
  if (includeDefault) departments.add(DEFAULT_DESK_DEPARTMENT);
  return { all: false, departments: [...departments], includeDefault };
}
