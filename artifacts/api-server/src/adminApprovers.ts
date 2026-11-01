import { and, ne, sql, type SQL } from "drizzle-orm";
import { staffAccounts } from "@workspace/db";
import { db } from "./db";

export type ApproverRole = "super" | "finance" | "compliance";

const hasRole = (role: string): SQL => sql`${staffAccounts.roles} @> ${JSON.stringify([role])}::jsonb`;

/**
 * Roles that can approve an action needing `role`. Must agree with `canApprove` in fourEyes.ts.
 * No role (or an unknown one) means any staff member with at least one role.
 */
export function holdsApproverRole(role: ApproverRole | null | undefined): SQL {
  switch (role) {
    case "finance":
      return sql`(${hasRole("super_admin")} OR ${hasRole("finance")})`;
    case "compliance":
      return sql`(${hasRole("super_admin")} OR ${hasRole("compliance")})`;
    case "super":
      return hasRole("super_admin");
    default:
      return sql`jsonb_array_length(${staffAccounts.roles}) > 0`;
  }
}

type Database = Pick<typeof db, "select">;

/**
 * Active staff accounts, other than the actor, who could approve an action needing `approverRole`.
 *
 * Staff live in `staff_accounts`. This used to count admin flags on the customer `users` table,
 * which no longer reflects who can sign in to the console, so dual control could report "no other
 * approver" and offer the single-person emergency override.
 */
export async function countOtherActiveAdmins(
  actorId: string,
  approverRole?: ApproverRole | null,
  database: Database = db,
): Promise<number> {
  const [row] = await database
    .select({ count: sql<number>`cast(count(*) as int)` })
    .from(staffAccounts)
    .where(
      and(
        sql`${staffAccounts.status} = 'ACTIVE'`,
        ne(staffAccounts.id, actorId),
        holdsApproverRole(approverRole),
      ),
    );
  return row?.count ?? 0;
}
