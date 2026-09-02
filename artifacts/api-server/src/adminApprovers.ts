/**
 * Who, other than the actor, could approve a dual-control action.
 *
 * ## Why this is its own module
 *
 * `fourEyes.ts` is deliberately dependency-free — `node:crypto` and Express types
 * only — so that the whole dual-control policy can be tested without a database.
 * That is worth preserving, so the one query the policy needs lives here instead.
 *
 * It was inline in `routes.ts` as a closure passed to `dualControl(...)`, where it
 * could not be executed by a test. That is the wrong place for it: this predicate
 * decides whether a money-moving admin action proceeds WITHOUT a second pair of
 * eyes, and the failure that matters is silent. If it wrongly returns 0, dual
 * control is bypassed on a deployment that has other administrators — the exact
 * control being relied on, disabled, with a `critical` audit event that reads as
 * expected behaviour rather than as an alarm.
 *
 * Being a named export in a small module means the query itself can be run against
 * a real query planner, which is the only way to know it is right.
 */

import { and, eq, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "./db";

/** The roles a dual-control action can demand of its approver. Mirrors `DualControlAction`. */
export type ApproverRole = "super" | "finance" | "compliance";

/**
 * The SQL half of `canApprove`'s role test.
 *
 * ## Why this duplication exists, and how it is kept honest
 *
 * `canApprove` in fourEyes.ts decides whether a specific admin may approve a
 * specific draft; that module is deliberately database-free, so it cannot ask
 * "does such an admin exist?". This predicate answers that in SQL. The two must
 * agree exactly, and their disagreement is precisely the bug that made every
 * balance adjustment on this deployment impossible — see the module docblock.
 *
 * So they are pinned together by a test that enumerates every role against every
 * combination of admin flags and asserts the SQL answer equals the `canApprove`
 * answer. That test, not this comment, is what stops them drifting.
 *
 * ## The default is deliberately the broad one
 *
 * An unrecognised role returns `undefined` — no role filter — which counts every
 * peer admin and therefore *over*-reports eligible approvers. That direction
 * re-creates the deadlock: annoying, immediate, and nothing unsafe happens. The
 * opposite default ("nobody holds a role I do not recognise") would report 0 and
 * silently BYPASS dual control the moment a fourth role was added to the union.
 * Given a choice between a control that jams and a control that opens, a control
 * that moves money must jam.
 */
export function holdsApproverRole(role: ApproverRole | null | undefined): SQL | undefined {
  switch (role) {
    case "finance":
      // A super admin may approve anything, exactly as `canApprove` allows.
      return or(eq(users.isSuperAdmin, true), eq(users.isFinanceAdmin, true));
    case "compliance":
      return or(eq(users.isSuperAdmin, true), eq(users.isComplianceAdmin, true));
    case "super":
      return eq(users.isSuperAdmin, true);
    default:
      return undefined;
  }
}

/** The minimum surface this query needs, so a test can pass a PGlite-backed handle. */
type Database = Pick<typeof db, "select">;

/**
 * How many OTHER administrators could approve an action requested by `actorId`,
 * given the role that action demands of its approver.
 *
 * Four conditions, each load-bearing:
 *
 *   - `isAdmin` — a non-admin cannot approve, so counting them would report an
 *     approver who does not exist and re-create the deadlock this exists to detect.
 *   - `ne(id, actorId)` — excluding the requester is the entire point. Counting
 *     yourself makes every sole administrator look like they have an approver, which
 *     is precisely the state that made every dual-control route impossible to use.
 *   - not suspended — a suspended admin cannot sign in, so treating them as eligible
 *     reinstates the deadlock in a way that is very hard to diagnose, because the
 *     account looks present in the admin list.
 *   - holds the required role — for the same reason as `isAdmin`, one level deeper.
 *     `USER_BALANCE_ADJUST` needs a *finance* approver; an admin with no role flags
 *     is counted by the first three conditions and then refused by `canApprove`.
 *     See below for why that combination was fatal.
 *
 * ## The bug this parameter fixes
 *
 * Production held two admins: a super admin, and one account with `is_admin = true`
 * and no role flags at all. Asking only "is there anybody else?" returned 1, so dual
 * control applied — and then the only candidate could not satisfy it, because
 * `USER_BALANCE_ADJUST` requires `finance` and that account held neither
 * `is_finance_admin` nor `is_super_admin`.
 *
 * The result was a draft nobody on the deployment could ever approve. Manual balance
 * adjustment was not "restricted", it was impossible, and it failed by quietly
 * queueing: the operator saw "needs a second administrator's approval", asked the
 * only other administrator, and discovered that administrator had no approve button.
 * Three identical orphaned drafts in `admin_pending_actions` are what that looked
 * like from the operator's side.
 *
 * Asking the right question — "is there anybody who could actually approve THIS?" —
 * makes the existing sole-administrator degradation cover this case too: the action
 * proceeds, loudly, and dual control resumes by itself the moment a second eligible
 * approver exists. Which is the behaviour `countEligibleApprovers` in fourEyes.ts
 * already promised.
 *
 * `cast(count(*) as int)` rather than a bare `count(*)`: Postgres `count` is
 * `bigint`, and node-postgres returns `bigint` as a STRING to avoid precision loss.
 * A raw count would therefore yield `"0"`, and `"0" === 0` is false — so the
 * sole-administrator branch would never fire and the fix would silently do nothing.
 * That direction fails safe, but it fails.
 *
 * Returns 0 rather than throwing on an empty result, which is the strict direction:
 * 0 means "nobody else", which is the only value that permits a bypass, so it is
 * also the value most worth being sure about. See the test for why that is deliberate
 * rather than convenient.
 */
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
        /*
         * `and()` ignores undefined, so an action with no required role keeps the
         * original three-condition behaviour rather than accidentally filtering.
         */
        holdsApproverRole(approverRole),
        /*
         * `is_suspended` is NOT NULL with a default of false in the schema, so the
         * `isNull` branch is unreachable today. Kept because the cost is nothing and
         * the failure mode it guards against is severe: were the column ever made
         * nullable, `eq(isSuspended, false)` alone would evaluate to NULL — not true
         * — for those rows, quietly dropping real administrators from the count and
         * bypassing dual control.
         */
        or(eq(users.isSuspended, false), isNull(users.isSuspended)),
      ),
    );
  return row?.count ?? 0;
}
