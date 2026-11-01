import { ASSIGNABLE_DEPARTMENTS, type AdminDepartment } from "../admin/staffId.js";

/*
 * Which department a case or chat is with, and who may open it.
 *
 * Cases and chats start with Customer Support and can be passed to another department. Only that
 * department's staff can see or work them; super admins see every queue. A staff member's
 * department is set at invite time (staffRoutes.ts, readDepartment). Customer Support also includes
 * anyone with the Support role.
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
