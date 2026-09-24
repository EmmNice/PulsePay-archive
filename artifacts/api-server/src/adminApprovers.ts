import { and, eq, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "./db";

export type ApproverRole = "super" | "finance" | "compliance";

export function holdsApproverRole(role: ApproverRole | null | undefined): SQL | undefined {
  switch (role) {
    case "finance":
      return or(eq(users.isSuperAdmin, true), eq(users.isFinanceAdmin, true));
    case "compliance":
      return or(eq(users.isSuperAdmin, true), eq(users.isComplianceAdmin, true));
    case "super":
      return eq(users.isSuperAdmin, true);
    default:
      return undefined;
  }
}

type Database = Pick<typeof db, "select">;

export async function countOtherActiveAdmins(
  actorId: string,
  approverRole?: ApproverRole | null,
  database: Database = db,
): Promise<number> {
  const [row] = await database
    .select({ count: sql<number>`cast(count(*) as int)` })
    .from(users)
    .where(
      and(
        eq(users.isAdmin, true),
        ne(users.id, actorId),
        holdsApproverRole(approverRole),
        or(eq(users.isSuspended, false), isNull(users.isSuspended)),
      ),
    );
  return row?.count ?? 0;
}
